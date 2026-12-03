package com.nexus.school.ui

import android.app.DatePickerDialog
import android.os.Bundle
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CalendarToday
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.nexus.school.data.Student
import com.nexus.school.data.SyncDatabase
import com.nexus.school.network.saveAttendanceEvents
import com.nexus.school.network.saveSubjectAttendanceEvents
import com.nexus.school.security.IdentityManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.LocalDate
import java.time.format.DateTimeFormatter

// ─── Attendance Status Enum ───────────────────────────────────────────────────
private enum class AttendanceStatus { PRESENT, ABSENT, LATE }

private val AttendanceStatus.label get() = when (this) {
    AttendanceStatus.PRESENT -> "Present"
    AttendanceStatus.ABSENT  -> "Absent"
    AttendanceStatus.LATE    -> "Late"
}

private val AttendanceStatus.color get() = when (this) {
    AttendanceStatus.PRESENT -> Color(0xFF4ADE80) // Green
    AttendanceStatus.ABSENT  -> Color(0xFFFF5252) // Red
    AttendanceStatus.LATE    -> Color(0xFFFFB300) // Amber
}

// Cycles Absent → Present → Late → Absent (default unmarked = Absent)
private fun AttendanceStatus.next() = when (this) {
    AttendanceStatus.ABSENT  -> AttendanceStatus.PRESENT
    AttendanceStatus.PRESENT -> AttendanceStatus.LATE
    AttendanceStatus.LATE    -> AttendanceStatus.ABSENT
}

// ─── Activity ─────────────────────────────────────────────────────────────────
class AttendanceActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val className       = intent.getStringExtra(EXTRA_CLASS_NAME) ?: ""
        val schoolName      = intent.getStringExtra(EXTRA_SCHOOL_NAME) ?: "Nexus School"
        val primaryColorHex = intent.getStringExtra(EXTRA_PRIMARY_COLOR) ?: "#1A237E"
        val initialSubject  = intent.getStringExtra(EXTRA_SUBJECT_NAME) ?: ""
        val canTakeDaily    = intent.getBooleanExtra(EXTRA_CAN_TAKE_DAILY, true)
        val subjectOptions  = intent.getStringArrayListExtra(EXTRA_SUBJECTS) ?: arrayListOf()
        val primaryColor    = try {
            Color(android.graphics.Color.parseColor(primaryColorHex))
        } catch (e: Exception) { Color(0xFF1A237E) }

        setContent {
            MaterialTheme {
                AttendanceScreen(
                    className      = className,
                    schoolName     = schoolName,
                    primaryColor   = primaryColor,
                    initialSubject = initialSubject,
                    canTakeDaily   = canTakeDaily,
                    subjectOptions = subjectOptions,
                    onClose        = { finish() }
                )
            }
        }
    }

    companion object {
        const val EXTRA_CLASS_NAME      = "class_name"
        const val EXTRA_SCHOOL_NAME     = "school_name"
        const val EXTRA_PRIMARY_COLOR   = "primary_color"
        const val EXTRA_SUBJECT_NAME    = "subject_name"
        const val EXTRA_CAN_TAKE_DAILY  = "can_take_daily"
        const val EXTRA_SUBJECTS        = "subjects_list"
    }
}

// ─── Root Screen ──────────────────────────────────────────────────────────────
@Composable
private fun AttendanceScreen(
    className: String,
    schoolName: String,
    primaryColor: Color,
    initialSubject: String = "",
    canTakeDaily: Boolean = true,
    subjectOptions: List<String> = emptyList(),
    onClose: () -> Unit
) {
    val context   = LocalContext.current
    val scope     = rememberCoroutineScope()
    val identityManager = remember { IdentityManager(context) }
    val isAttendanceLocked = remember { identityManager.isAttendanceLocked() }
    val isStaffUser = remember { identityManager.isStaffRole() }

    val availableSubjects = remember(subjectOptions, initialSubject) {
        (subjectOptions + listOfNotNull(initialSubject.takeIf { it.isNotBlank() })).distinct().sorted()
    }

    // ── State ────────────────────────────────────────────────────────────────
    var selectedDate  by remember { mutableStateOf(LocalDate.now()) }
    var isSubjectMode by remember { mutableStateOf(!canTakeDaily && availableSubjects.isNotEmpty()) }
    var selectedSubject by remember {
        mutableStateOf(
            when {
                initialSubject.isNotBlank() -> initialSubject
                availableSubjects.isNotEmpty() -> availableSubjects.first()
                else -> ""
            }
        )
    }
    var students      by remember { mutableStateOf<List<Student>>(emptyList()) }
    var isLoading     by remember { mutableStateOf(true) }
    var isSaving      by remember { mutableStateOf(false) }
    var showConfirmDialog by remember { mutableStateOf(false) }

    // Student list filtered to subject enrollment when in Subject mode (else full class)
    val uniqueStudents = remember(students, isSubjectMode, selectedSubject) {
        val base = if (isSubjectMode && selectedSubject.isNotBlank()) {
            val subMatched = students.filter { it.subject.equals(selectedSubject, ignoreCase = true) }
            if (subMatched.isNotEmpty()) subMatched else students
        } else {
            students
        }
        base.distinctBy { it.id }.sortedBy { it.name }
    }

    // Attendance status per student_id — default all to ABSENT
    val statusMap = remember { mutableStateMapOf<String, AttendanceStatus>() }

    val dateFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd")
    val displayFormatter = DateTimeFormatter.ofPattern("EEE, d MMM yyyy")

    // ── Load students & existing attendance for the selected date / mode ──────
    LaunchedEffect(className, selectedDate, isSubjectMode, selectedSubject) {
        isLoading = true
        withContext(Dispatchers.IO) {
            val db = SyncDatabase.getDatabase(context)

            val loaded = db.studentDao().getStudentsByClass(className)
            val dateStr = selectedDate.format(dateFormatter)

            val existing: Map<String, String> = if (isSubjectMode && selectedSubject.isNotBlank()) {
                db.studentDao()
                    .getSubjectAttendanceByClassSubjectAndDate(className, selectedSubject, dateStr)
                    .associate { it.student_id to it.status }
            } else {
                db.studentDao()
                    .getAttendanceByClassAndDate(className, dateStr)
                    .associate { it.student_id to it.status }
            }

            withContext(Dispatchers.Main) {
                students = loaded
                statusMap.clear()
                val scopedRoster = if (isSubjectMode && selectedSubject.isNotBlank()) {
                    val subMatched = loaded.filter { it.subject.equals(selectedSubject, ignoreCase = true) }
                    if (subMatched.isNotEmpty()) subMatched else loaded
                } else {
                    loaded
                }
                // Seed status map: use persisted value or default ABSENT
                scopedRoster.distinctBy { it.id }.forEach { student ->
                    val savedStatus = existing[student.id]?.trim()?.lowercase()
                    statusMap[student.id] = when (savedStatus) {
                        "present" -> AttendanceStatus.PRESENT
                        "late"    -> AttendanceStatus.LATE
                        else      -> AttendanceStatus.ABSENT
                    }
                }
                isLoading = false
            }
        }
    }

    // ── Date picker launcher ──────────────────────────────────────────────────
    fun showDatePicker() {
        val picker = DatePickerDialog(
            context,
            { _, year, month, day ->
                selectedDate = LocalDate.of(year, month + 1, day)
            },
            selectedDate.year,
            selectedDate.monthValue - 1,
            selectedDate.dayOfMonth
        )
        // Prevent teachers from selecting future dates for attendance
        picker.datePicker.maxDate = System.currentTimeMillis()
        picker.show()
    }

    // ── Save handler ──────────────────────────────────────────────────────────
    fun executeSaveRegister() {
        if (!isStaffUser) {
            Toast.makeText(context, "Admin/Management roles monitor attendance only.", Toast.LENGTH_SHORT).show()
            return
        }
        scope.launch {
            isSaving = true
            val records = uniqueStudents.associate { s ->
                s.id to (statusMap[s.id] ?: AttendanceStatus.ABSENT).label
            }
            val dateStr = selectedDate.format(dateFormatter)
            if (isSubjectMode && selectedSubject.isNotBlank()) {
                saveSubjectAttendanceEvents(
                    context     = context,
                    className   = className,
                    subjectName = selectedSubject,
                    date        = dateStr,
                    records     = records
                )
            } else {
                saveAttendanceEvents(
                    context   = context,
                    className = className,
                    date      = dateStr,
                    records   = records
                )
            }
            isSaving = false
            Toast.makeText(context, "✅ Register saved!", Toast.LENGTH_SHORT).show()
            onClose()
        }
    }

    // ── Summary counters ──────────────────────────────────────────────────────
    val presentCount = uniqueStudents.count { (statusMap[it.id] ?: AttendanceStatus.ABSENT) == AttendanceStatus.PRESENT }
    val absentCount  = uniqueStudents.count { (statusMap[it.id] ?: AttendanceStatus.ABSENT) == AttendanceStatus.ABSENT }
    val lateCount    = uniqueStudents.count { (statusMap[it.id] ?: AttendanceStatus.ABSENT) == AttendanceStatus.LATE }

    // ── UI ────────────────────────────────────────────────────────────────────
    Surface(modifier = Modifier.fillMaxSize(), color = Color(0xFF0A0E2E)) {
        Column(modifier = Modifier.fillMaxSize()) {

            // ── Header ────────────────────────────────────────────────────────
            AttendanceHeader(
                schoolName   = schoolName,
                className    = if (isSubjectMode && selectedSubject.isNotBlank()) "$className · $selectedSubject" else className,
                primaryColor = primaryColor,
                selectedDate = selectedDate.format(displayFormatter),
                isLocked     = isAttendanceLocked || !isStaffUser,
                onDateClick  = { showDatePicker() },
                onClose      = onClose
            )

            // ── Mode Toggle & Subject Selector (when eligible) ────────────────
            if (availableSubjects.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xFF0D1138))
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    if (canTakeDaily) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            listOf(false to "📅 Daily Roll Call", true to "📚 Subject Roll Call").forEach { (subjMode, label) ->
                                val selected = isSubjectMode == subjMode
                                Surface(
                                    modifier = Modifier.clickable { isSubjectMode = subjMode },
                                    shape = RoundedCornerShape(50),
                                    color = if (selected) primaryColor else Color.White.copy(alpha = 0.1f)
                                ) {
                                    Text(
                                        text = label,
                                        color = Color.White,
                                        fontSize = 12.sp,
                                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                                    )
                                }
                            }
                        }
                    }
                    if (isSubjectMode && availableSubjects.size > 1) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            availableSubjects.forEach { subj ->
                                val selected = selectedSubject == subj
                                Surface(
                                    modifier = Modifier.clickable { selectedSubject = subj },
                                    shape = RoundedCornerShape(50),
                                    color = if (selected) primaryColor else Color.White.copy(alpha = 0.08f)
                                ) {
                                    Text(
                                        text = subj,
                                        color = Color.White,
                                        fontSize = 11.sp,
                                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // ── Summary Chips ─────────────────────────────────────────────────
            SummaryRow(
                presentCount = presentCount,
                absentCount  = absentCount,
                lateCount    = lateCount
            )

            // ── Instruction Banner ────────────────────────────────────────────
            if (!isLoading && uniqueStudents.isNotEmpty()) {
                Text(
                    text = "Tap a student to cycle: Absent → Present → Late (Default: Absent)",
                    color = Color.White.copy(alpha = 0.45f),
                    fontSize = 11.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp)
                )
            }

            // ── Student List ─────────────────────────────────────────────────
            Box(modifier = Modifier.weight(1f)) {
                when {
                    isLoading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(color = primaryColor)
                    }
                    uniqueStudents.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text("No students found for $className.", color = Color.White.copy(alpha = 0.4f), textAlign = TextAlign.Center)
                    }
                    else -> LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        itemsIndexed(uniqueStudents, key = { _, s -> s.id }) { index, student ->
                            val currentStatus = statusMap[student.id] ?: AttendanceStatus.ABSENT
                            AttendanceStudentRow(
                                index    = index + 1,
                                student  = student,
                                status   = currentStatus,
                                onClick  = {
                                    if (isAttendanceLocked || !isStaffUser) {
                                        val msg = if (!isStaffUser) "Admin roles monitor attendance only." else "🔒 Attendance registry is locked for editing."
                                        Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
                                    } else {
                                        statusMap[student.id] = currentStatus.next()
                                    }
                                }
                            )
                        }
                    }
                }
            }

            // ── Save Button ──────────────────────────────────────────────────
            Button(
                onClick  = {
                    if (isAttendanceLocked || !isStaffUser) {
                        onClose()
                    } else if (!isSaving) {
                        if (absentCount > 0) showConfirmDialog = true
                        else executeSaveRegister()
                    }
                },
                enabled  = isAttendanceLocked || !isStaffUser || (!isLoading && !isSaving && uniqueStudents.isNotEmpty()),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 16.dp)
                    .height(56.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (isAttendanceLocked || !isStaffUser) Color.Gray else primaryColor
                ),
                shape  = RoundedCornerShape(16.dp)
            ) {
                if (isSaving) {
                    CircularProgressIndicator(color = Color.White, modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                } else {
                    if (isAttendanceLocked || !isStaffUser) {
                        Text("Close Window", fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    } else {
                        Icon(Icons.Default.Check, contentDescription = null, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Save Register", fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }

    if (showConfirmDialog) {
        val label = if (isSubjectMode && selectedSubject.isNotBlank()) "$selectedSubject · $className" else className
        AlertDialog(
            onDismissRequest = { showConfirmDialog = false },
            title = { Text("Confirm Roll Call", fontWeight = FontWeight.Bold) },
            text = {
                Text("Save attendance for $label on ${selectedDate.format(displayFormatter)}?\n\n• Present: $presentCount\n• Late: $lateCount\n• Absent: $absentCount")
            },
            confirmButton = {
                Button(onClick = {
                    showConfirmDialog = false
                    executeSaveRegister()
                }) {
                    Text("Save")
                }
            },
            dismissButton = {
                TextButton(onClick = { showConfirmDialog = false }) {
                    Text("Cancel")
                }
            }
        )
    }
}

// ─── Header ───────────────────────────────────────────────────────────────────
@Composable
private fun AttendanceHeader(
    schoolName: String,
    className: String,
    primaryColor: Color,
    selectedDate: String,
    isLocked: Boolean = false,
    onDateClick: () -> Unit,
    onClose: () -> Unit
) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .background(
                Brush.horizontalGradient(listOf(primaryColor, primaryColor.copy(alpha = 0.7f)))
            )
            .padding(horizontal = 20.dp, vertical = 20.dp)
    ) {
        // Close button
        IconButton(
            onClick  = onClose,
            modifier = Modifier.align(Alignment.TopEnd)
        ) {
            Icon(Icons.Default.Close, contentDescription = "Close", tint = Color.White.copy(alpha = 0.8f))
        }

        Column {
            Text(
                text = schoolName.uppercase(),
                color = Color.White.copy(alpha = 0.7f),
                fontSize = 10.sp,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = 2.sp
            )
            Spacer(Modifier.height(2.dp))
            Text(
                text = "Attendance — $className",
                color = Color.White,
                fontSize = 22.sp,
                fontWeight = FontWeight.ExtraBold
            )
            if (isLocked) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = "🔒 Locked by Admin",
                    color = Color(0xFFFF8A80),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Bold
                )
            }
            Spacer(Modifier.height(12.dp))
            // Date picker chip
            Surface(
                modifier = Modifier.clickable { onDateClick() },
                shape    = RoundedCornerShape(50),
                color    = Color.White.copy(alpha = 0.18f)
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        Icons.Default.CalendarToday,
                        contentDescription = "Pick date",
                        tint = Color.White,
                        modifier = Modifier.size(16.dp)
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(selectedDate, color = Color.White, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                }
            }
        }
    }
}

// ─── Summary Row ──────────────────────────────────────────────────────────────
@Composable
private fun SummaryRow(presentCount: Int, absentCount: Int, lateCount: Int) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0xFF0D1138))
            .padding(horizontal = 16.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        SummaryChip(label = "Present", count = presentCount, color = Color(0xFF4ADE80), modifier = Modifier.weight(1f))
        SummaryChip(label = "Absent",  count = absentCount,  color = Color(0xFFFF5252), modifier = Modifier.weight(1f))
        SummaryChip(label = "Late",    count = lateCount,    color = Color(0xFFFFB300), modifier = Modifier.weight(1f))
    }
}

@Composable
private fun SummaryChip(label: String, count: Int, color: Color, modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier,
        shape    = RoundedCornerShape(10.dp),
        color    = color.copy(alpha = 0.12f)
    ) {
        Column(
            modifier = Modifier.padding(vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Text(count.toString(), color = color, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold)
            Text(label, color = color.copy(alpha = 0.8f), fontSize = 11.sp, fontWeight = FontWeight.Medium)
        }
    }
}

// ─── Student Row ──────────────────────────────────────────────────────────────
@Composable
private fun AttendanceStudentRow(
    index: Int,
    student: Student,
    status: AttendanceStatus,
    onClick: () -> Unit
) {
    val animatedColor by animateColorAsState(
        targetValue = status.color,
        animationSpec = tween(durationMillis = 200),
        label = "statusColor"
    )
    val animatedBg by animateColorAsState(
        targetValue = status.color.copy(alpha = 0.08f),
        animationSpec = tween(durationMillis = 200),
        label = "statusBg"
    )

    Surface(
        modifier  = Modifier.fillMaxWidth().clickable { onClick() },
        shape     = RoundedCornerShape(14.dp),
        color     = animatedBg,
        tonalElevation = 0.dp
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            // Index circle
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(animatedColor.copy(alpha = 0.2f)),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = index.toString(),
                    color = animatedColor,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Bold
                )
            }

            Spacer(Modifier.width(14.dp))

            // Student name + ID
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text     = student.name,
                    color    = Color.White,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text  = student.id,
                    color = Color.White.copy(alpha = 0.4f),
                    fontSize = 11.sp
                )
            }

            // Status badge
            Surface(
                shape = RoundedCornerShape(50),
                color = animatedColor.copy(alpha = 0.18f)
            ) {
                Text(
                    text = status.label,
                    color = animatedColor,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp)
                )
            }
        }
    }
}
