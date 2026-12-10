export interface IlSubjectSummary {
  packs?: Record<string, unknown> | null;
  packs_completed?: number | null;
  total_score?: number | null;
  average?: number | null;
}

export interface ResultStudentLike {
  average?: number | string | null;
  curriculum_type?: string | null;
  il_subjects?: IlSubjectSummary[] | null;
}

/**
 * Determine whether a queried student record (Standard or ILS/ACE) has graded work.
 * Standard students rely on a positive numeric average; ILS/ACE students use PAC progress
 * because `average` is intentionally unranked ("—") at the student level.
 */
export function isResultStudentGraded(student: ResultStudentLike | null | undefined): boolean {
  if (!student) return false;

  const numericAvg = typeof student.average === "number"
    ? student.average
    : Number(student.average);
  if (Number.isFinite(numericAvg) && numericAvg > 0) {
    return true;
  }

  if (Array.isArray(student.il_subjects)) {
    return student.il_subjects.some((sub) => {
      if (!sub) return false;
      if ((sub.packs_completed ?? 0) > 0) return true;
      if ((sub.total_score ?? 0) > 0) return true;
      if ((sub.average ?? 0) > 0) return true;
      return Boolean(sub.packs && Object.keys(sub.packs).length > 0);
    });
  }

  return false;
}
