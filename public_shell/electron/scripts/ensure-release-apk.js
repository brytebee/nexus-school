const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const androidDir = path.resolve(__dirname, '../../android');
const flavorPath = path.resolve(__dirname, '../build-flavor.json');

let isDemoBuild = process.env.DEMO_BUILD === 'true';
if (!isDemoBuild && fs.existsSync(flavorPath)) {
  try {
    isDemoBuild = Boolean(JSON.parse(fs.readFileSync(flavorPath, 'utf8'))?.demoBuild);
  } catch (_) {}
}

const releaseDir = path.resolve(androidDir, 'build/outputs/apk/release');
const apkPath = path.join(releaseDir, 'Nexus-release.apk');
const demoApkCopyPath = path.join(releaseDir, 'Nexus-demo-release.apk');

console.log(`🔍 [Release Guard] Checking Android APK (${isDemoBuild ? 'DEMO' : 'PROD'} flavor)...`);

function findNewestApk(dir) {
  if (!fs.existsSync(dir)) return null;
  const apks = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.apk'))
    .map((f) => ({ p: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return apks[0]?.p || null;
}

const flavorSubdir = isDemoBuild
  ? path.resolve(androidDir, 'build/outputs/apk/demo/release')
  : path.resolve(androidDir, 'build/outputs/apk/prod/release');

const existingFlavorApk = findNewestApk(flavorSubdir);

if (!existingFlavorApk) {
  console.log(`⚠️ [Release Guard] ${isDemoBuild ? 'Demo' : 'Prod'} release APK not found. Compiling...`);

  const gradleProps = path.resolve(androidDir, 'gradle.properties');
  if (!fs.existsSync(gradleProps)) {
    fs.writeFileSync(
      gradleProps,
      'android.useAndroidX=true\nandroid.nonTransitiveRClass=true\norg.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8\n'
    );
    console.log('📝 [Release Guard] Created fallback gradle.properties with android.useAndroidX=true');
  }

  const isWin = process.platform === 'win32';
  const gradlewCmd = isWin ? 'gradlew.bat' : './gradlew';
  if (!isWin) {
    try { fs.chmodSync(path.join(androidDir, 'gradlew'), 0o755); } catch (_) {}
  }

  const gradleTask = isDemoBuild ? 'assembleDemoRelease' : 'assembleProdRelease';
  const signingArgs = [];
  if (process.env.ANDROID_STORE_PASSWORD && process.env.ANDROID_KEY_ALIAS && process.env.ANDROID_KEY_PASSWORD) {
    signingArgs.push(
      `-PNEXUS_STORE_FILE=nexus-release.jks`,
      `-PNEXUS_STORE_PASSWORD=${process.env.ANDROID_STORE_PASSWORD}`,
      `-PNEXUS_KEY_ALIAS=${process.env.ANDROID_KEY_ALIAS}`,
      `-PNEXUS_KEY_PASSWORD=${process.env.ANDROID_KEY_PASSWORD}`
    );
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(`⚙️  [Release Guard] Running ${gradleTask} (attempt ${attempt}/2)...`);
      execSync(`${gradlewCmd} ${gradleTask} ${signingArgs.join(' ')}`.trim(), {
        cwd: androidDir,
        stdio: 'inherit',
        shell: isWin,
        env: { ...process.env },
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        console.warn(`⚠️ [Release Guard] Transient Gradle error on attempt ${attempt}; retrying in 10s...`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
      }
    }
  }
  if (lastErr) {
    console.error(`❌ [Release Guard] Failed to compile Android APK (${gradleTask}).`);
    process.exit(1);
  }
}

const builtApk = findNewestApk(flavorSubdir) || (fs.existsSync(apkPath) ? apkPath : null);
if (!builtApk || !fs.existsSync(builtApk)) {
  console.error(`❌ [Release Guard] Android APK missing after build in ${flavorSubdir}`);
  process.exit(1);
}

fs.mkdirSync(releaseDir, { recursive: true });
if (builtApk !== apkPath) fs.copyFileSync(builtApk, apkPath);
if (isDemoBuild && builtApk !== demoApkCopyPath) fs.copyFileSync(builtApk, demoApkCopyPath);

const stat = fs.statSync(apkPath);
console.log(`✅ [Release Guard] Verified ${isDemoBuild ? 'DEMO' : 'PROD'} release APK: ${apkPath} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
