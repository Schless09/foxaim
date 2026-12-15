/**
 * Per-candidate switches for extra signals (peopleSignals.ts). No imports, so the profile
 * module can use it without a cycle.
 */

export type MpcSignalSettings = {
  /** Someone in a hiring-manager title for their area just joined a matching company (paid). */
  hiring_managers: boolean;
  /** Someone in their target role just left a matching company (paid). */
  openings: boolean;
  /** A matching company just raised (free). */
  funding: boolean;
  /** No longer used: there is no monthly cap (switches opt in or out; credits are the limit). */
  monthly_people_cap: number;
};

export const MPC_SIGNAL_DEFAULT_CAP = 25;
export const MPC_SIGNAL_CAP_OPTIONS = [10, 25, 50, 100] as const;

export const MPC_SIGNAL_SETTINGS_OFF: MpcSignalSettings = {
  hiring_managers: false,
  openings: false,
  funding: false,
  monthly_people_cap: MPC_SIGNAL_DEFAULT_CAP,
};

/** What a new candidate starts with: everything on, default cap. */
export const MPC_SIGNAL_SETTINGS_ON: MpcSignalSettings = {
  hiring_managers: true,
  openings: true,
  funding: true,
  monthly_people_cap: MPC_SIGNAL_DEFAULT_CAP,
};

export function normalizeMpcSignalSettings(raw: unknown): MpcSignalSettings {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const cap = Math.floor(Number(record.monthly_people_cap));
  return {
    hiring_managers: record.hiring_managers === true,
    openings: record.openings === true,
    funding: record.funding === true,
    monthly_people_cap: (MPC_SIGNAL_CAP_OPTIONS as readonly number[]).includes(cap) ? cap : MPC_SIGNAL_DEFAULT_CAP,
  };
}

export function mpcPaidSignalsOn(settings: MpcSignalSettings): boolean {
  return settings.hiring_managers || settings.openings;
}
