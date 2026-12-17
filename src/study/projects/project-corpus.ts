// Empty public adapter. No project records are distributed.
export default {
  "schemaVersion": 1,
  "rights": "internal_analysis_only",
  "learningStatus": "observations_only_not_human_preferences",
  "counts": {
    "allPaths": 0,
    "classifications": {
      "promotional_voice_or_logo": 0,
      "music_project": 0,
      "backup": 0
    },
    "musicPathsHashed": 0,
    "uniqueMusicHashes": 0,
    "pathFamilies": 0,
    "unavailableRoots": [],
    "savedProjectsInspected": 0,
    "reusedDiscoveryRecords": 0,
    "newStructureExtractions": 0,
    "failures": 0,
    "openedInLive": 0,
    "audioHeard": 0,
    "originalFilesChanged": 0
  },
  "projects": [] as Array<{id: string, sha256: string, family: string, title: string, source: {rootId: string, relativePath: string}, bytes: number, creator: string, tempo: number, trackCount: number, arrangementClipCount: number, arrangementEndBeats: number, locators: Array<unknown>, pluginNames: Array<string>, pluginIdentities: Array<{format: string, name: string, manufacturer: number}>, pluginAvailability: string, dependencyCounts: {stored_path_exists: number, unresolved_in_allowed_roots: number}, clipSignatures: Array<{numerator: string, denominator: string, occurrences: number}>, automationEnvelopeCount: number, automationEventCount: number, lessonCandidates: Array<{sourceId:string, relation:string, versionAligned:boolean, relativePath:string}>, coverage: {savedStructure: string, openedInLive: boolean, audioHeard: boolean, intentLearned: boolean, humanAccepted: boolean}, nameInferredRoles: {kick: number, snare_clap: number, hats: number, effects: number, bass: number, percussion: number, lead: number, pad: number, chords: number, vocal: number, arpeggio: number}, sourceUnchanged: boolean}>
};
