// Empty public adapter. No project records are distributed.
export default {
  "schemaVersion": 1,
  "rights": "internal_analysis_only",
  "studies": [] as Array<{family: string, evidenceKind: string, states: Array<{label: string, projectId: string, sha256: string, trackCount: number, arrangementClipCount: number, arrangementEndBeats: number, storedArrangementMidiNotes: number, recognizedTrackAutomationEnvelopes: number}>, observations: Array<string>, openQuestions: Array<string>, intentVerified: boolean, musicalQualityJudged: boolean}>,
  "learningStatus": "observations_only_not_human_preferences"
};
