export type ScoringFormat = "MP" | "IMP";
export type TournamentStatus = "OPEN" | "CLOSED" | "RUNNING" | "FINISHED";
export type AdmissionMode = "OPEN" | "TD_APPROVAL";
export type RegistrationStatus = "APPROVED" | "PENDING" | "REJECTED";
export type MovementType = "HOWELL" | "MITCHELL" | "MULTIPLEX" | "CUSTOM_JSON";
export type BoardSource = "GENERATED" | "PBN_IMPORT";
export type TableRuntimeStatus = "READY" | "PLAYING" | "PAUSED" | "FINISHED";
export type ReviewFlagStatus = "OPEN" | "RESOLVED";
export type SeatLabel = "N" | "E" | "S" | "W";

export interface TournamentSummary {
  id: string;
  title: string;
  dateIso: string;
  scoringFormat: ScoringFormat;
  rounds: number;
  boardsPerRound: number;
  maxPairs?: number;
  registeredCount: number; // aantal APPROVED
  pendingCount?: number; // optioneel, alleen voor TD
  tdDisplayName: string;
  admissionMode: AdmissionMode;
  requiresJoinCode: boolean;
  status: TournamentStatus;
  competitionId?: string;
  expiresAt?: number;
}

export interface TournamentMeta {
  id: string;
  title: string;
  dateIso: string;
  scoringFormat: ScoringFormat;
  rounds: number;
  boardsPerRound: number;
  maxPairs?: number;
  tdId?: string;
  tdDisplayName: string;
  admissionMode: AdmissionMode;
  status: TournamentStatus;
  joinCodeHash?: string;
  tdTokenHash: string;
  tdRecoveryCodeHash: string;
  competitionId?: string;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicTournamentMeta {
  id: string;
  title: string;
  dateIso: string;
  scoringFormat: ScoringFormat;
  rounds: number;
  boardsPerRound: number;
  maxPairs?: number;
  tdId?: string;
  tdDisplayName: string;
  admissionMode: AdmissionMode;
  requiresJoinCode: boolean;
  status: TournamentStatus;
  competitionId?: string;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicRegistration {
  pairId: string;
  player1Name: string;
  player2Name?: string;
  status: RegistrationStatus;
  isRobot?: boolean;
  createdAt: number;
  updatedAt?: number;
}

export interface ApprovedPairEntry {
  pairId: string;
  pairNumber?: number;
  player1Name: string;
  player2Name?: string;
  isRobot?: boolean;
}

export interface StoredPairRegistration {
  pairId: string;
  player1Name: string;
  player2Name?: string;
  status: RegistrationStatus;
  isRobot?: boolean;
  participantTokenHash: string;
  recoveryCodeHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface MovementAssignment {
  round: number;
  tableId: string;
  nsPairId: string; // pairId, pairNumber-string of "BYE"
  ewPairId: string; // pairId, pairNumber-string of "BYE"
  boardGroup: number | string;
}

export interface StoredMovement {
  type: MovementType;
  name: string;
  totalPairs: number;
  isOdd: boolean;
  rounds: number;
  boardsPerRound: number;
  assignments: MovementAssignment[];
  updatedAt: number;
}

export interface StoredBoards {
  source: BoardSource;
  count: number;
  pbnText?: string;
  ddResults?: Record<number, unknown>;
  updatedAt: number;
}

export interface PairSeatingEntry {
  pairNumber: number;
  pairId: string; // pairId of "BYE"
  isRobot?: boolean;
}

export interface StoredPairSeating {
  entries: PairSeatingEntry[];
  updatedAt: number;
}

export interface RuntimeTableState {
  status: TableRuntimeStatus;
  currentBoard?: number;
  pausedReason?: string;
  substitutions?: Partial<Record<SeatLabel, string>>;
  lastResetAt?: number;
}

export interface ReviewFlag {
  id: string;
  tableId: string;
  round: number;
  board?: number;
  seat?: SeatLabel | "O" | "Z";
  reason: string;
  note?: string;
  status: ReviewFlagStatus;
  resolution?: string;
  source?: "td" | "player";
  createdByPairId?: string;
  createdAt: number;
  updatedAt?: number;
  resolvedAt?: number;
}

export interface TdAnnouncement {
  id: string;
  text: string;
  ts: number;
  type: "broadcast" | "restart";
}

export interface StoredRuntime {
  currentRound: number;
  pausedAll: boolean;
  pauseReason?: string;
  tables: Record<string, RuntimeTableState>;
  reviewFlags: ReviewFlag[];
  lastAnnouncement?: TdAnnouncement;
  updatedAt: number;
}

export type IntegritySignalType = "device" | "focus_loss";
export type IntegrityAlertSeverity = "low" | "high";
export type IntegrityAlertCode =
  | "SAME_BROWSER"
  | "SIMILAR_DEVICE"
  | "FOCUS_LOSS";

export interface IntegrityDeviceRecord {
  pairId: string;
  seatLabel: string;
  deviceId?: string;
  deviceSignature?: string;
  tableId?: string;
  boardNo?: number;
  updatedAt: number;
}

export interface IntegrityAlert {
  id: string;
  code: IntegrityAlertCode;
  severity: IntegrityAlertSeverity;
  players: Array<{
    pairId: string;
    seatLabel: string;
    name?: string;
  }>;
  tableId?: string;
  boardNo?: number;
  awayCount?: number;
  awayMs?: number;
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface StoredIntegrity {
  devices: Record<string, IntegrityDeviceRecord>;
  alerts: IntegrityAlert[];
  updatedAt: number;
}

export interface StandingEntry {
  pairId: string;
  pairNumber: number;
  player1Name: string;
  player2Name?: string;
  totalScore: number;
  percentage?: number;
  impTotal?: number;
  rank: number;
}

export type BoardResultDeclarer = "N" | "O" | "Z" | "W" | null;
export type BoardResultDoubled = "X" | "XX";
export type BoardResultVulnerable = "none" | "NS" | "EW" | "both";
export type BoardResultSource = "tricks" | "claim";

export interface StoredBoardResult {
  key: string; // `${tableId}:${round}:${boardNo}`
  idempotencyKey: string;
  tableId: string;
  round: number;
  boardNo: number;
  contract: string | null;
  declarer: BoardResultDeclarer;
  doubled?: BoardResultDoubled;
  tricksWon: { NS: number; EW: number };
  vulnerable: BoardResultVulnerable;
  scoreNS: number;
  source: BoardResultSource;
  submittedBy: "td" | "participant";
  submittedByPairId?: string;
  receivedAt: number;
}

export interface StoredResults {
  finalizedAt?: number;
  standings: StandingEntry[];
  exportedAt?: number;
  updatedAt: number;
}

/** Legacy v1 gecombineerde structuur (alleen voor lazy migratie). */
export interface StoredTournament {
  id: string;
  title: string;
  dateIso: string;
  scoringFormat: ScoringFormat;
  rounds: number;
  boardsPerRound: number;
  maxPairs?: number;
  tdDisplayName: string;
  admissionMode: AdmissionMode;
  status: TournamentStatus;
  tdTokenHash: string;
  tdRecoveryCodeHash: string;
  joinCodeHash?: string;
  competitionId?: string;
  registrations: StoredPairRegistration[];
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
}

export interface CreateTournamentInput {
  title: string;
  dateIso: string;
  scoringFormat: ScoringFormat;
  rounds: number;
  boardsPerRound: number;
  maxPairs?: number;
  tdId?: string;
  tdDisplayName?: string;
  admissionMode?: AdmissionMode;
  joinCode?: string;
  competitionId?: string;
}

export interface UpdateTournamentInput {
  title?: string;
  dateIso?: string;
  scoringFormat?: ScoringFormat;
  rounds?: number;
  boardsPerRound?: number;
  maxPairs?: number | null;
  admissionMode?: AdmissionMode;
  joinCode?: string | null;
  status?: TournamentStatus;
  competitionId?: string | null;
}

export interface CompetitionTeam {
  id: string;
  label: string;
  members: string[];
}

export interface StoredCompetition {
  id: string;
  name: string;
  scoringFormat: ScoringFormat;
  tdTokenHash: string;
  tournamentIds: string[];
  minSessionsForRanking?: number;
  missedSessionPercentage?: number;
  teams?: CompetitionTeam[];
  createdAt: number;
  updatedAt: number;
}

export interface PublicCompetition {
  id: string;
  name: string;
  scoringFormat: ScoringFormat;
  tournamentIds: string[];
  minSessionsForRanking?: number;
  missedSessionPercentage?: number;
  teams?: CompetitionTeam[];
  createdAt: number;
  updatedAt: number;
}
