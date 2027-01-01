import type { CompetitionTeam, ScoringFormat } from "./types";

export interface CompetitionStandingSourceRow {
  pairId: string;
  player1Name: string;
  player2Name?: string;
  totalScore: number;
  percentage?: number;
  impTotal?: number;
}

export interface CompetitionTournamentExport {
  standings?: CompetitionStandingSourceRow[];
}

export interface CompetitionRulesConfig {
  scoringFormat: ScoringFormat;
  minSessionsForRanking?: number;
  missedSessionPercentage?: number;
  teams?: CompetitionTeam[];
}

export interface CompetitionStandingEntry {
  pairKey: string;
  pairId: string;
  player1Name: string;
  player2Name?: string;
  tournamentsPlayed: number;
  totalScore: number;
  averagePercentage?: number;
  impTotal?: number;
  qualified: boolean;
  rank: number | null;
}

interface PreparedTeam {
  id: string;
  label: string;
  memberSet: Set<string>;
}

export function resolveCompetitionPairIdentity(
  row: Pick<CompetitionStandingSourceRow, "pairId" | "player1Name" | "player2Name">,
  preparedTeams: PreparedTeam[]
): { pairKey: string; player1Name: string; player2Name?: string } {
  const names = [row.player1Name, row.player2Name ?? ""]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (names.length >= 2 && preparedTeams.length > 0) {
    for (const team of preparedTeams) {
      if (names.every((n) => team.memberSet.has(n))) {
        return {
          pairKey: `team:${team.id}`,
          player1Name: team.label,
        };
      }
    }
  }

  const pairKey = [...names].sort().join("|") || row.pairId;
  return {
    pairKey,
    player1Name: row.player1Name,
    ...(row.player2Name ? { player2Name: row.player2Name } : {}),
  };
}

export function computeCompetitionStandings(
  config: CompetitionRulesConfig,
  tournamentExports: CompetitionTournamentExport[]
): CompetitionStandingEntry[] {
  const preparedTeams: PreparedTeam[] = (config.teams ?? []).map((team) => ({
    id: team.id,
    label: team.label,
    memberSet: new Set(
      team.members.map((m) => m.trim().toLowerCase()).filter(Boolean)
    ),
  }));

  const aggMap = new Map<
    string,
    {
      pairKey: string;
      pairId: string;
      player1Name: string;
      player2Name?: string;
      tournamentsPlayed: number;
      totalScore: number;
      percentageSum: number;
      percentageCount: number;
      impTotal: number;
    }
  >();

  for (const exp of tournamentExports) {
    for (const row of exp.standings ?? []) {
      const identity = resolveCompetitionPairIdentity(row, preparedTeams);
      const existing = aggMap.get(identity.pairKey) ?? {
        pairKey: identity.pairKey,
        pairId: row.pairId,
        player1Name: identity.player1Name,
        ...(identity.player2Name ? { player2Name: identity.player2Name } : {}),
        tournamentsPlayed: 0,
        totalScore: 0,
        percentageSum: 0,
        percentageCount: 0,
        impTotal: 0,
      };
      existing.tournamentsPlayed += 1;
      existing.totalScore += row.totalScore;
      if (typeof row.percentage === "number") {
        existing.percentageSum += row.percentage;
        existing.percentageCount += 1;
      }
      if (typeof row.impTotal === "number") {
        existing.impTotal += row.impTotal;
      }
      aggMap.set(identity.pairKey, existing);
    }
  }

  const totalSessions = tournamentExports.length;
  const { scoringFormat, minSessionsForRanking, missedSessionPercentage } =
    config;

  const entries: CompetitionStandingEntry[] = Array.from(aggMap.values()).map(
    (e) => {
      const qualified =
        minSessionsForRanking === undefined ||
        e.tournamentsPlayed >= minSessionsForRanking;
      const missedCount = Math.max(0, totalSessions - e.tournamentsPlayed);

      let averagePercentage: number | undefined;
      if (e.percentageCount > 0) {
        const useMissedPenalty =
          scoringFormat === "MP" &&
          qualified &&
          missedCount > 0 &&
          typeof missedSessionPercentage === "number";
        const effectiveAvg = useMissedPenalty
          ? (e.percentageSum + missedCount * missedSessionPercentage) /
            (e.percentageCount + missedCount)
          : e.percentageSum / e.percentageCount;
        averagePercentage = Math.round(effectiveAvg * 100) / 100;
      }

      return {
        pairKey: e.pairKey,
        pairId: e.pairId,
        player1Name: e.player1Name,
        ...(e.player2Name ? { player2Name: e.player2Name } : {}),
        tournamentsPlayed: e.tournamentsPlayed,
        totalScore: e.totalScore,
        ...(averagePercentage !== undefined ? { averagePercentage } : {}),
        ...(scoringFormat === "IMP" ? { impTotal: e.impTotal } : {}),
        qualified,
        rank: null,
      };
    }
  );

  entries.sort((a, b) => {
    if (a.qualified !== b.qualified) {
      return a.qualified ? -1 : 1;
    }
    const av =
      scoringFormat === "IMP"
        ? (a.impTotal ?? a.totalScore)
        : (a.averagePercentage ?? a.totalScore);
    const bv =
      scoringFormat === "IMP"
        ? (b.impTotal ?? b.totalScore)
        : (b.averagePercentage ?? b.totalScore);
    return bv - av;
  });

  let nextRank = 1;
  for (const entry of entries) {
    if (entry.qualified) {
      entry.rank = nextRank++;
    } else {
      entry.rank = null;
    }
  }

  return entries;
}
