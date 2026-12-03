/** Canonical client-facing filename for the admin-uploaded Prosperity Builder Scorecard® PDF. */
export function prosperityBuilderScorecardReportFileName(projectName?: string | null): string {
  const safe =
    String(projectName || 'Project')
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '')
      .replace(/\s+/g, ' ')
      .trim() || 'Project';
  return `Prosperity Builder Scorecard - ${safe} Report.pdf`;
}
