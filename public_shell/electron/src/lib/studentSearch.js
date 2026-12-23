'use strict';

/**
 * Build a multi-key SQLite WHERE clause for searching students across
 * ID, name, admission_no, reg_no, class/arm, guardian name/email, and both
 * primary & secondary parent phones (with trailing-10-digit normalization).
 */
function buildElectronStudentSearchClause(rawQuery, alias = 's') {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return { clause: '', params: [] };

  const pat = `%${q}%`;
  const digits = q.replace(/\D/g, '');
  const phonePat = digits.length >= 7 ? `%${digits.slice(-10)}%` : pat;

  const clauses = [
    `LOWER(COALESCE(${alias}.id, '')) LIKE ?`,
    `LOWER(COALESCE(${alias}.name, '')) LIKE ?`,
    `LOWER(COALESCE(${alias}.admission_no, '')) LIKE ?`,
    `LOWER(COALESCE(${alias}.reg_no, '')) LIKE ?`,
    `LOWER(COALESCE(${alias}.class_name, '')) LIKE ?`,
    `LOWER(TRIM(COALESCE(${alias}.class_name, '') || ' ' || COALESCE(${alias}.class_arm, ''))) LIKE ?`,
    `LOWER(COALESCE(${alias}.parent_name, '')) LIKE ?`,
    `LOWER(COALESCE(${alias}.parent_email, '')) LIKE ?`,
    `COALESCE(${alias}.parent_phone, '') LIKE ?`,
    `COALESCE(${alias}.parent_phone_2, '') LIKE ?`,
  ];
  const params = [pat, pat, pat, pat, pat, pat, pat, pat, pat, pat];

  if (digits.length >= 7) {
    clauses.push(
      `REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${alias}.parent_phone, ''), ' ', ''), '-', ''), '+', ''), '(', '') LIKE ?`,
      `REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${alias}.parent_phone_2, ''), ' ', ''), '-', ''), '+', ''), '(', '') LIKE ?`
    );
    params.push(phonePat, phonePat);
  }

  return {
    clause: `(${clauses.join(' OR ')})`,
    params,
  };
}

module.exports = {
  buildElectronStudentSearchClause,
};
