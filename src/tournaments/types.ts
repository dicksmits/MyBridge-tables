export type ScoringFormat = "MP" | "IMP";
export type TournamentStatus = "OPEN" | "CLOSED" | "RUNNING" | "FINISHED";
export type AdmissionMode = "OPEN" | "TD_APPROVAL";
export type RegistrationStatus = "APPROVED" | "PENDING" | "REJECTED";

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
}

export interface PublicRegistration {
  pairId: string;
  player1Name: string;
  player2Name?: string;
  status: RegistrationStatus;
  createdAt: number;
}

export interface StoredPairRegistration {
  pairId: string;
  player1Name: string;
  player2Name?: string;
  status: RegistrationStatus;
  participantTokenHash: string;
  recoveryCodeHash: string;
  createdAt: number;
  updatedAt: number;
}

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
  tdDisplayName: string;
  admissionMode?: AdmissionMode;
  joinCode?: string;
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
}
