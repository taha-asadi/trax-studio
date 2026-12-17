// Empty public adapter. No project records are distributed.
export default {
  "schemaVersion": 1,
  "coverageLayer": "",
  "projects": [] as Array<{projectId: string, sourceSha256: string, observedAt: string, evidenceKind: string, openedInLive: boolean, savedPathMatchedCopy: boolean, sourceUnchanged: boolean, tempo: number, timeSignature: {numerator: number, denominator: number}, regularTrackCount: number, arrangementReadableTracks: number, arrangementUnreadableTracks: number, observedArrangementClipBounds: number, observationTruncated: boolean, notesVerified: boolean, routingVerified: boolean, automationVerified: boolean, audioHeard: boolean, humanAccepted: boolean, sourceEvidence: string, sourceEvidenceSha256: string, limits: Array<string>}>,
  "summary": {
    "openedInLive": 0,
    "audioHeard": 0,
    "humanAccepted": 0,
    "runState": "",
    "remainingInCurrentQueue": 0,
    "limitation": ""
  },
  "statusEvidence": "",
  "rights": "internal_analysis_only",
  "learningStatus": "observations_only_not_human_preferences"
};
