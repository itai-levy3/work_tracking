import { getCurrentUserEmail } from "@/lib/localAuth";
import { calculateStatutoryPayroll, StatutoryPayrollResult } from "@/lib/payrollTax";
import {
  fetchPdfArchiveEntry,
  PulledData,
  pushDeleteFoodEntry,
  pushDeletePayrollActual,
  pushDeleteWorkHour,
  pushDeleteWorkHoursRange,
  pushFoodEntry,
  pushPayrollActual,
  pushPdfArchiveEntry,
  pushSettings,
  pushWorkHour,
} from "@/lib/supabaseSync";

/**
 * "YYYY-MM-DD" built directly from local calendar components — never via `Date#toISOString()`,
 * which converts to UTC first. In any timezone ahead of UTC (e.g. Israel), midnight-local on the
 * 1st (or last day) of a month rolls back a calendar day in UTC, so `new Date(y,m,1).toISOString()`
 * silently produces the LAST day of the PREVIOUS month. That shifted every month/year date-range
 * filter in this file one day early, which on the actual last day of a month excluded that day's
 * own entry entirely — the "clock-in does nothing" bug.
 */
const localDateKey = (year: number, month: number, day: number): string =>
  `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

export type DayFraction = "full" | "three_quarters" | "half" | "quarter";

/**
 * "worked" (default) | "vacation" | "sick" | "holiday" (חג — always paid in full, never counted
 * against vacation/sick balances) | "off" (לא עובד — always unpaid, never counted against
 * vacation/sick balances).
 */
export type DayStatus = "worked" | "vacation" | "sick" | "holiday" | "off";

/** One clock-in/clock-out segment within a day. Days with a single shift never need this — only
 * a day where the employee clocked back in after already clocking out earlier gets more than one. */
export interface WorkHourSegment {
  start: string;
  end: string | null;
  evening?: boolean;
}

export interface WorkHour {
  date: string;
  hours_worked: number;
  start_time: string | null;
  end_time: string | null;
  /** Full breakdown when a day has more than one clock-in/out (e.g. left and came back). When
   * present, hours_worked is always the sum of every completed segment's duration, and
   * start_time/end_time always mirror the LAST (most recent) segment for backward compatibility. */
  segments?: WorkHourSegment[];
  status?: string | null;
  /** Fraction of a day for non-"worked" entries (full / 3-4 / half). Ignored for "worked". */
  fraction?: DayFraction;
  /** Whether a non-"worked" entry is paid. "holiday" is always paid, "off" is always unpaid — only vacation/sick are user-toggled. */
  paid?: boolean;
  /**
   * On a "worked" day that fell short of its daily target, marks the shortfall as covered by
   * leave instead of a missing-hours shortfall. Deducts (target - worked) / target as a
   * fractional day from that leave type's yearly balance.
   */
  deficitCoveredBy?: "vacation" | "sick";
  /**
   * Only meaningful when status === "holiday" and fraction !== "full": the holiday's own fraction
   * is always paid in full and never touches any balance, but the REST of the day is automatically
   * a vacation-day request. true (default when unset) = that remainder is paid vacation (deducted
   * from the vacation balance, possibly negative). false = the remainder is unpaid and excluded
   * from salary, same as any other unpaid leave.
   */
  remainderPaid?: boolean;
  /**
   * Set only by the "עבדתי גם חלק מהיום" split-day flow: the leave portion's exact hour count
   * (e.g. 2.5), overriding `fraction` for every balance/reporting calculation via
   * effectiveDayFraction — precise instead of snapped to one of the 4 fraction presets.
   */
  leaveHours?: number;
  /** Marks this specific "worked" day as an evening shift — its target comes from evening_shift_hours. */
  evening?: boolean;
  /** A free-text note/event left on this day (e.g. "יציאה מוקדמת ב-15:30"), settable in advance via Schedule. */
  note?: string;
  /**
   * Set only when clocking in on a day NOT in `settings.work_days` (e.g. clocking in on a Friday
   * when Friday isn't a scheduled work day) after the user confirms a one-time working day and
   * states how many hours they plan to work. Purely a display value for the live countdown /
   * estimated-exit time on Home — the actual daily target for payroll stays 0 for this day, so
   * every hour worked counts as overtime, matching a genuinely unscheduled work day.
   */
  oneTimePlannedHours?: number;
  /**
   * A day split into several independent categories at once — e.g. 3/4 מחלה + 1/4 חג, or worked
   * the morning + vacation the rest — built by the "יום מגוון" editor. When set, this is the
   * single source of truth for the day (status/fraction/leaveHours above are ignored entirely) and
   * every part is accounted for on its own terms: its own balance deduction, its own paid/unpaid
   * treatment. A mixed day never earns overtime — like the older single-leave split-day flow, its
   * worked hours are always paid at the plain rate, since these are irregular days, not the
   * ordinary attendance-tracking flow overtime tiers were built for.
   */
  dayParts?: DayPart[];
  /**
   * Only meaningful together with dayParts' "worked"-category hours: caps how many of them count
   * toward the plain daily target before overtime kicks in, instead of a mixed day's worked hours
   * never earning overtime (the plain default — see computeRawMonthPay). Set by the "חול המועד"
   * flow, whose work portion is a REDUCED target (e.g. 3/4 of a normal day), not skipped entirely
   * like a one-time unscheduled shift (oneTimePlannedHours) — every minute past it is genuinely
   * overtime. Also read live, while the shift is still open, to drive the countdown/estimated-exit
   * display against that reduced target instead of the day's normal full target.
   */
  overtimeTargetHours?: number;
  /**
   * Set from the in-shift button "אני יודע שאעשה יותר מ-4 שעות נוספות היום". Without it, a shift
   * still open more than 4 hours past the day's target is closed automatically (see
   * autoCloseOverrunShifts). With it, the shift stays open for the rest of that day and is only
   * closed automatically once the day itself has passed.
   */
  allowLongOvertime?: boolean;
}

/** One category-slice of a "mixed day" (יום מגוון). Only ever read when WorkHour.dayParts is set. */
export interface DayPart {
  id: string;
  category: DayStatus;
  /** Resolved duration in hours — the single source of truth for this slice, however it was
   * entered (exact clock times or a day-fraction of the daily target). */
  hours: number;
  /** Present only when this slice was entered via exact clock times (for display, not accounting). */
  start?: string | null;
  end?: string | null;
  /** Meaningful only for vacation/sick — "worked" is always paid, "holiday" is always paid in
   * full, and "off" is always unpaid, exactly like a plain single-status day. */
  paid?: boolean;
}

/** Formats a decimal hours value as "H:MM" (e.g. 8.75 -> "8:45"), never a decimal point. */
export const formatHM = (hoursDecimal: number): string => {
  const totalMinutes = Math.round(hoursDecimal * 60);
  const sign = totalMinutes < 0 ? "-" : "";
  const abs = Math.abs(totalMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${h}:${String(m).padStart(2, "0")}`;
};

export const fractionMultiplier = (fraction: DayFraction | undefined): number => {
  switch (fraction) {
    case "three_quarters":
      return 0.75;
    case "half":
      return 0.5;
    case "quarter":
      return 0.25;
    default:
      return 1;
  }
};

/**
 * The fraction of a full day a leave entry's `fraction` field represents — EXCEPT when the entry
 * was created via the "עבדתי גם חלק מהיום" split-day flow, which records the leave portion as a
 * precise hour count (`leaveHours`, e.g. 2.5h) instead of one of the 4 coarse presets. Every place
 * that turns a leave entry into a day-fraction (balance usage, holidayDays/unpaidLeaveDays/
 * unpaidOffDays reporting) goes through this instead of calling fractionMultiplier directly, so a
 * split day's exact hours are respected everywhere consistently.
 */
export const effectiveDayFraction = (w: { fraction?: DayFraction; leaveHours?: number }, target: number): number => {
  if (w.leaveHours !== undefined && target > 0) return Math.min(1, Math.max(0, w.leaveHours / target));
  return fractionMultiplier(w.fraction);
};

export type AccrualMethod = "lump_sum" | "monthly";

/**
 * One overtime tier: rate for the Nth hour of overtime (array index 0 = 1st hour past the daily
 * target, index 1 = 2nd hour, etc). Up to 5 tiers; overtime beyond the configured tiers keeps
 * paying at the last tier's rate.
 */
export interface OvertimeTier {
  rateType: "percent" | "fixed";
  rateValue: number;
}

export interface PayLineItem {
  label: string;
  amount: number;
}

export interface UserSettings {
  /**
   * "full_time" (default) = a fixed weekly schedule (work_days/hours_per_day) drives daily targets,
   * overtime, and the deficit tracker. "part_time" = no fixed schedule at all — just a monthly hour
   * goal (part_time_monthly_target_hours); every hour worked is paid at the plain hourly rate (no
   * daily target to exceed, so no overtime tiers), and clocking in asks how many hours are planned
   * today (or leaves it open, counting up instead of down until clocked out).
   */
  employment_type?: "full_time" | "part_time";
  /** Monthly hours goal for a part-time schedule — purely a personal target, not a payroll cap. */
  part_time_monthly_target_hours?: number;
  work_days: Record<string, boolean>;
  hours_per_day: Record<string, number>;
  hourly_rate: number;
  /**
   * "hourly" (default) = hourly_rate is used as-is. "cap" = a fixed monthly salary ceiling;
   * regular hours can never earn more than salary_cap_amount in a given month — the effective
   * hourly rate for that month is derived (salary_cap_amount ÷ that month's total scheduled
   * regular hours) so a fully-worked schedule lands exactly on the cap. Overtime is paid on top,
   * uncapped, same as always. See computeEffectiveHourlyRateForMonth.
   */
  salary_mode?: "hourly" | "cap";
  salary_cap_amount?: number;
  evening_shift_enabled?: boolean;
  evening_shift_hours?: number;
  /** Evening shift pay: % of the hourly rate for every hour of an evening day (unset = plain rate), and one flat % for its overtime hours (unset = the normal overtime tiers). */
  evening_shift_rate_percent?: number;
  evening_shift_overtime_rate_percent?: number;
  overtime_calc_enabled?: boolean;
  /** Up to 5 tiers, applied in order (by hour number) to hours worked beyond the daily target. */
  overtime_tiers?: OvertimeTier[];
  /**
   * true = overtime premium only counts once a full hour past the daily target is completed
   * (the leftover fraction is paid at the regular rate). false (default) = the premium accrues
   * proportionally from the first minute past the target.
   */
  overtime_round_hours?: boolean;
  /**
   * "current" (default) = overtime pay counts in the payslip for the month it was actually
   * worked. "next" = some workplaces settle overtime a month behind — hours worked in August
   * appear on September's payslip — so that month's payroll excludes its own overtime and
   * includes the PREVIOUS month's instead.
   */
  overtime_payout_month?: "current" | "next";
  /**
   * "current" (default) = a month's missing hours and unpaid vacation/sick days cut that same month's
   * pay. "next" = the cut is baked into the following month's payslip instead (same idea as
   * overtime_payout_month), and the unpaid leave days applied then are reduced by the vacation/sick
   * days that accrued in between.
   */
  shortfall_payout_month?: "current" | "next";
  /** Fixed monthly additions (e.g. travel allowance) added to every month's payroll report. */
  fixed_components?: PayLineItem[];
  /**
   * true (default) = the "ברוטו" figure shown includes fixed_components/food allowance, matching
   * how it was always shown. false = "ברוטו" is base pay only (regular + overtime, whatever the
   * cap or hourly rate produces) with fixed_components/food shown as separate additions on top —
   * for anyone whose real payslip reports gross that way instead.
   */
  fixed_components_in_gross?: boolean;
  /** Fixed monthly deductions (e.g. pension) subtracted from every month's payroll report. */
  deductions?: PayLineItem[];
  /** Total vacation/sick days granted per calendar year. */
  annual_vacation_days?: number;
  annual_sick_days?: number;
  /** Whether the year's quota is all available on Jan 1, or accrues 1/12 per completed month. */
  vacation_accrual_method?: AccrualMethod;
  sick_accrual_method?: AccrualMethod;
  /** ISO date (yyyy-MM-dd). Used to prorate the first calendar year if employment started after Jan 1. */
  employment_start_date?: string | null;
  /**
   * Workplace-mandated minimum vacation days that must be used within a calendar year (0/undefined
   * = no minimum). Prorated for a mid-year employment start, same as a lump-sum accrual.
   */
  min_vacation_days_required?: number;
  /**
   * How many days a vacation/sick balance may go negative before the app blocks further paid
   * requests and forces "unpaid" instead. undefined = not configured yet (the quick-mark flow asks
   * for this the first time a request would exceed a 0/positive balance).
   */
  vacation_negative_limit?: number;
  sick_negative_limit?: number;

  // ---- Statutory payroll (Israeli income tax / National Insurance / Health Insurance / pension / Keren Hishtalmut) ----
  /** "manual" (default) keeps today's behavior — the 3 mandatory deductions below are exactly what's entered.
   * "automatic" computes them from the official bracket tables in src/lib/payrollTax.ts instead. */
  statutory_deduction_mode?: "automatic" | "manual";
  tax_credit_points?: number;
  manual_income_tax?: number;
  manual_national_insurance?: number;
  manual_health_insurance?: number;
  /** Pension and Keren Hishtalmut are never mandatory — each has its own on/off switch regardless of statutory_deduction_mode. */
  pension_enabled?: boolean;
  pension_employee_rate?: number; // percent, e.g. 6 = 6%
  pension_base_mode?: "full" | "custom";
  pension_custom_base?: number;
  training_fund_enabled?: boolean;
  training_fund_employee_rate?: number; // percent, e.g. 2.5 = 2.5%
  training_fund_base_mode?: "full" | "custom";
  training_fund_custom_base?: number;

  // ---- Food card / meal-budget tracking (see src/lib/foodCard.ts) ----
  food_card_enabled?: boolean;
  /** true = a real employer-issued card; false = voluntary tracking with no physical card. */
  food_card_has_card?: boolean;
  /** Refills to this amount at the start of every calendar month. */
  food_card_monthly_amount?: number;
  /** Per-day spending ceiling some employers impose. 0/undefined = no daily cap. */
  food_card_daily_cap?: number;
  /** Saved meal places (e.g. "מסעדה ליד העבודה" · ₪32) — one tap logs an expense at that price
   * instantly instead of typing the amount every time. Editable in place if the price changes. */
  food_presets?: FoodPreset[];

  /**
   * How the dedicated "חול המועד" home-page button splits that day: "three_quarters_work"
   * (default) = 3/4 of the daily target is a normal workday (or vacation, the user's choice) and
   * 1/4 is always a company-paid חג. "half_work" = the same, but the split is 50/50 instead.
   * "fully_paid" = the entire day is company-paid חג — no work, no vacation deduction, no choice
   * to offer at all.
   */
  chol_hamoed_mode?: "three_quarters_work" | "half_work" | "fully_paid";
}

/** The fraction of chol hamoed's daily target that's a normal workday (or vacation) rather than
 * the always-company-paid חג remainder — see UserSettings.chol_hamoed_mode. */
export const getCholHamoedWorkFraction = (settings: UserSettings): number => {
  switch (settings.chol_hamoed_mode) {
    case "half_work":
      return 0.5;
    case "fully_paid":
      return 0;
    default:
      return 0.75;
  }
};

export interface FoodPreset {
  id: string;
  name: string;
  amount: number;
}

/** One food/meal expense logged against the monthly food-card budget. */
export interface FoodEntry {
  id: string;
  date: string; // yyyy-MM-dd
  time?: string; // HH:mm
  /** Amount actually charged against the tracked budget — capped at the daily ceiling when one is configured. */
  cardAmount: number;
  /** Extra amount the employee paid personally when a purchase exceeded the daily cap. */
  personalTopUp?: number;
  note?: string;
}

/** A month-end payslip PDF, auto-archived so the gross salary stays on record even though the
 * live in-app view only ever shows a forecast. Only the 3 most recent months are kept. */
export interface PdfArchiveEntry {
  year: number;
  month: number; // 0-indexed
  generatedAt: string; // ISO timestamp
  dataUrl: string; // jsPDF's own "datauristring" output
}

/** One reason chip for a payroll deviation — "less" reasons only ever offered when the actual
 * net was lower than estimated, "more" only when it was higher. */
export interface PayrollDeviationReason {
  id: string;
  label: string;
  direction: "less" | "more";
}

export const PAYROLL_DEVIATION_REASONS: PayrollDeviationReason[] = [
  { id: "higher_tax", label: "ניכוי מס גבוה יותר ממה שהוזן", direction: "less" },
  { id: "advance_or_loan", label: "מקדמה או הלוואה שקוזזה", direction: "less" },
  { id: "unreported_absence", label: "ימי היעדרות שלא דווחו במערכת", direction: "less" },
  { id: "penalty_or_delay", label: "קנס או עיכוב תשלום", direction: "less" },
  { id: "missing_deduction", label: "ניכוי אחר שלא הוגדר בהגדרות", direction: "less" },
  { id: "less_other", label: "משהו אחר", direction: "less" },
  { id: "bonus", label: "בונוס או מענק", direction: "more" },
  { id: "expense_reimbursement", label: "החזר הוצאות", direction: "more" },
  { id: "retroactive_fix", label: "תיקון רטרואקטיבי מחודש קודם", direction: "more" },
  { id: "missing_addition", label: "תוספת אחרת שלא הוגדרה בהגדרות", direction: "more" },
  { id: "more_other", label: "משהו אחר", direction: "more" },
];

/**
 * One month's reconciliation between the app's own computed net pay and what the user actually
 * received — logged locally only (not synced to Supabase yet) so future months can eventually
 * learn from the pattern. `aiAnalysis` holds the AI assistant's free-text read on `note`.
 */
/** Settings fields the AI deviation analysis is allowed to point at and propose a corrected
 * value for — deliberately narrow (only numeric payroll inputs) so a misread of the user's free
 * text can never silently touch anything else. "gross" fields (hourly_rate/salary_cap_amount) feed
 * gross pay itself, which then cascades through tax non-linearly — unlike "amount" fields they
 * never get a deterministic auto-suggested value, only a flag that they're worth checking; in
 * practice a wrong effective hourly rate/cap is the single most common cause of a deviation that
 * isn't explained by a specific reported deduction, so these are checked first. */
export const CORRECTABLE_PAYROLL_FIELDS: { id: keyof UserSettings; label: string; kind: "amount" | "rate" | "points" | "gross" }[] = [
  { id: "hourly_rate", label: "שכר שעתי", kind: "gross" },
  { id: "salary_cap_amount", label: "תקרת שכר חודשית", kind: "gross" },
  { id: "manual_income_tax", label: "מס הכנסה", kind: "amount" },
  { id: "manual_national_insurance", label: "ביטוח לאומי", kind: "amount" },
  { id: "manual_health_insurance", label: "ביטוח בריאות", kind: "amount" },
  { id: "pension_employee_rate", label: "אחוז פנסיה", kind: "rate" },
  { id: "training_fund_employee_rate", label: "אחוז קרן השתלמות", kind: "rate" },
  { id: "tax_credit_points", label: "נקודות זיכוי", kind: "points" },
];

export interface PayrollActual {
  year: number;
  month: number; // 0-indexed
  actualNet: number;
  estimatedNet: number;
  reasonId?: string;
  note?: string;
  aiAnalysis?: string;
  /** A field from CORRECTABLE_PAYROLL_FIELDS the AI (or the user directly) pinned the deviation
   * to, with the value that would have made this month's estimate match what was actually
   * received. Kept only for backward compatibility with records saved before fieldOverrides
   * existed — new saves always use fieldOverrides instead, even for a single field. */
  overrideField?: string;
  overrideValue?: number;
  /** Any number of CORRECTABLE_PAYROLL_FIELDS corrected at once for this month — the full manual
   * editor lets the user fix income tax, National Insurance, Health Insurance, pension %, etc. all
   * together, not just the one field the AI happened to detect. */
  fieldOverrides?: Partial<Record<string, number>>;
  /** One-off items for this month only (a bonus, a one-time deduction the AI/estimate missed) —
   * applied directly to net (and to gross for additions) without re-running statutory tax, since
   * these are corrections to what was actually paid, not part of the modeled salary structure. */
  extraAdditions?: PayLineItem[];
  extraDeductions?: PayLineItem[];
  updatedAt: string; // ISO timestamp
}

interface LocalDataShape {
  settings: UserSettings;
  workHours: WorkHour[];
  foodEntries: FoodEntry[];
  pdfArchive: PdfArchiveEntry[];
  payrollActuals: PayrollActual[];
  profile: {
    firstName: string;
  };
}

type LocalUsersData = Record<string, LocalDataShape>;

export interface LocalBackupFile {
  version: 1;
  exported_at: string;
  user_settings: UserSettings;
  work_hours: WorkHour[];
}

const STORAGE_KEY = "worktrack_local_data_by_user_v1";
const LEGACY_STORAGE_KEY = "worktrack_local_data_v1";

const defaultSettings: UserSettings = {
  employment_type: "full_time",
  part_time_monthly_target_hours: 0,
  work_days: {
    monday: true,
    tuesday: true,
    wednesday: true,
    thursday: true,
    friday: true,
    saturday: false,
    sunday: false,
  },
  hours_per_day: {
    monday: 8,
    tuesday: 8,
    wednesday: 8,
    thursday: 8,
    friday: 8,
    saturday: 0,
    sunday: 0,
  },
  hourly_rate: 0,
  salary_mode: "hourly",
  salary_cap_amount: 0,
  evening_shift_enabled: false,
  evening_shift_hours: 7,
  overtime_calc_enabled: true,
  overtime_tiers: [
    { rateType: "percent", rateValue: 125 },
    { rateType: "percent", rateValue: 150 },
  ],
  overtime_round_hours: false,
  overtime_payout_month: "current",
  shortfall_payout_month: "current",
  fixed_components: [],
  fixed_components_in_gross: true,
  deductions: [],
  annual_vacation_days: 12,
  annual_sick_days: 18,
  vacation_accrual_method: "monthly",
  sick_accrual_method: "monthly",
  employment_start_date: null,
  min_vacation_days_required: 10,
  statutory_deduction_mode: "manual",
  tax_credit_points: 2.25,
  manual_income_tax: 0,
  manual_national_insurance: 0,
  manual_health_insurance: 0,
  pension_enabled: false,
  pension_employee_rate: 6,
  pension_base_mode: "full",
  pension_custom_base: 0,
  training_fund_enabled: false,
  training_fund_employee_rate: 2.5,
  training_fund_base_mode: "full",
  training_fund_custom_base: 0,
  food_card_enabled: false,
  food_card_has_card: true,
  food_card_monthly_amount: 0,
  food_card_daily_cap: 0,
  food_presets: [],
  chol_hamoed_mode: "three_quarters_work",
};

const defaultData: LocalDataShape = {
  settings: defaultSettings,
  workHours: [],
  foodEntries: [],
  pdfArchive: [],
  payrollActuals: [],
  profile: {
    firstName: "WorkTrack",
  },
};

const normalizeEmail = (email: string) => email.toLowerCase().trim();

const safeParseUserData = (raw: string | null): LocalDataShape => {
  if (!raw) return defaultData;
  try {
    const parsed = JSON.parse(raw) as Partial<LocalDataShape>;
    return {
      settings: {
        employment_type: parsed.settings?.employment_type ?? defaultSettings.employment_type,
        part_time_monthly_target_hours:
          typeof parsed.settings?.part_time_monthly_target_hours === "number"
            ? parsed.settings.part_time_monthly_target_hours
            : defaultSettings.part_time_monthly_target_hours,
        work_days: parsed.settings?.work_days ?? defaultSettings.work_days,
        hours_per_day: parsed.settings?.hours_per_day ?? defaultSettings.hours_per_day,
        hourly_rate:
          typeof parsed.settings?.hourly_rate === "number"
            ? parsed.settings.hourly_rate
            : defaultSettings.hourly_rate,
        salary_mode: parsed.settings?.salary_mode ?? defaultSettings.salary_mode,
        salary_cap_amount:
          typeof parsed.settings?.salary_cap_amount === "number" ? parsed.settings.salary_cap_amount : defaultSettings.salary_cap_amount,
        evening_shift_enabled: parsed.settings?.evening_shift_enabled ?? defaultSettings.evening_shift_enabled,
        evening_shift_rate_percent: parsed.settings?.evening_shift_rate_percent,
        evening_shift_overtime_rate_percent: parsed.settings?.evening_shift_overtime_rate_percent,
        evening_shift_hours:
          typeof parsed.settings?.evening_shift_hours === "number"
            ? parsed.settings.evening_shift_hours
            : defaultSettings.evening_shift_hours,
        overtime_calc_enabled: parsed.settings?.overtime_calc_enabled ?? defaultSettings.overtime_calc_enabled,
        overtime_tiers: Array.isArray(parsed.settings?.overtime_tiers) ? parsed.settings.overtime_tiers : defaultSettings.overtime_tiers,
        overtime_round_hours: parsed.settings?.overtime_round_hours ?? defaultSettings.overtime_round_hours,
        overtime_payout_month: parsed.settings?.overtime_payout_month ?? defaultSettings.overtime_payout_month,
        shortfall_payout_month: parsed.settings?.shortfall_payout_month ?? defaultSettings.shortfall_payout_month,
        fixed_components: Array.isArray(parsed.settings?.fixed_components) ? parsed.settings.fixed_components : defaultSettings.fixed_components,
        fixed_components_in_gross: parsed.settings?.fixed_components_in_gross ?? defaultSettings.fixed_components_in_gross,
        deductions: Array.isArray(parsed.settings?.deductions) ? parsed.settings.deductions : defaultSettings.deductions,
        annual_vacation_days:
          typeof parsed.settings?.annual_vacation_days === "number"
            ? parsed.settings.annual_vacation_days
            : defaultSettings.annual_vacation_days,
        annual_sick_days:
          typeof parsed.settings?.annual_sick_days === "number"
            ? parsed.settings.annual_sick_days
            : defaultSettings.annual_sick_days,
        vacation_accrual_method: parsed.settings?.vacation_accrual_method ?? defaultSettings.vacation_accrual_method,
        sick_accrual_method: parsed.settings?.sick_accrual_method ?? defaultSettings.sick_accrual_method,
        employment_start_date: parsed.settings?.employment_start_date ?? defaultSettings.employment_start_date,
        min_vacation_days_required:
          typeof parsed.settings?.min_vacation_days_required === "number"
            ? parsed.settings.min_vacation_days_required
            : defaultSettings.min_vacation_days_required,
        statutory_deduction_mode: parsed.settings?.statutory_deduction_mode ?? defaultSettings.statutory_deduction_mode,
        tax_credit_points:
          typeof parsed.settings?.tax_credit_points === "number" ? parsed.settings.tax_credit_points : defaultSettings.tax_credit_points,
        manual_income_tax:
          typeof parsed.settings?.manual_income_tax === "number" ? parsed.settings.manual_income_tax : defaultSettings.manual_income_tax,
        manual_national_insurance:
          typeof parsed.settings?.manual_national_insurance === "number"
            ? parsed.settings.manual_national_insurance
            : defaultSettings.manual_national_insurance,
        manual_health_insurance:
          typeof parsed.settings?.manual_health_insurance === "number"
            ? parsed.settings.manual_health_insurance
            : defaultSettings.manual_health_insurance,
        pension_enabled: parsed.settings?.pension_enabled ?? defaultSettings.pension_enabled,
        pension_employee_rate:
          typeof parsed.settings?.pension_employee_rate === "number"
            ? parsed.settings.pension_employee_rate
            : defaultSettings.pension_employee_rate,
        pension_base_mode: parsed.settings?.pension_base_mode ?? defaultSettings.pension_base_mode,
        pension_custom_base:
          typeof parsed.settings?.pension_custom_base === "number" ? parsed.settings.pension_custom_base : defaultSettings.pension_custom_base,
        training_fund_enabled: parsed.settings?.training_fund_enabled ?? defaultSettings.training_fund_enabled,
        training_fund_employee_rate:
          typeof parsed.settings?.training_fund_employee_rate === "number"
            ? parsed.settings.training_fund_employee_rate
            : defaultSettings.training_fund_employee_rate,
        training_fund_base_mode: parsed.settings?.training_fund_base_mode ?? defaultSettings.training_fund_base_mode,
        training_fund_custom_base:
          typeof parsed.settings?.training_fund_custom_base === "number"
            ? parsed.settings.training_fund_custom_base
            : defaultSettings.training_fund_custom_base,
        food_card_enabled: parsed.settings?.food_card_enabled ?? defaultSettings.food_card_enabled,
        food_card_has_card: parsed.settings?.food_card_has_card ?? defaultSettings.food_card_has_card,
        food_card_monthly_amount:
          typeof parsed.settings?.food_card_monthly_amount === "number"
            ? parsed.settings.food_card_monthly_amount
            : defaultSettings.food_card_monthly_amount,
        food_card_daily_cap:
          typeof parsed.settings?.food_card_daily_cap === "number" ? parsed.settings.food_card_daily_cap : defaultSettings.food_card_daily_cap,
        food_presets: Array.isArray(parsed.settings?.food_presets) ? parsed.settings.food_presets : defaultSettings.food_presets,
        chol_hamoed_mode: parsed.settings?.chol_hamoed_mode ?? defaultSettings.chol_hamoed_mode,
      },
      workHours: Array.isArray(parsed.workHours) ? parsed.workHours : [],
      foodEntries: Array.isArray(parsed.foodEntries) ? parsed.foodEntries : [],
      pdfArchive: Array.isArray(parsed.pdfArchive) ? parsed.pdfArchive : [],
      payrollActuals: Array.isArray(parsed.payrollActuals) ? parsed.payrollActuals : [],
      profile: {
        firstName: parsed.profile?.firstName || "WorkTrack",
      },
    };
  } catch {
    return defaultData;
  }
};

const safeParseUsers = (raw: string | null): LocalUsersData => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, Partial<LocalDataShape>>;
    const entries = Object.entries(parsed).map(([email, value]) => [normalizeEmail(email), safeParseUserData(JSON.stringify(value))]);
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
};

const writeUsersData = (data: LocalUsersData) => {
  if (typeof window === "undefined") return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
};

const readUsersData = (): LocalUsersData => {
  if (typeof window === "undefined") return {};
  const users = safeParseUsers(localStorage.getItem(STORAGE_KEY));
  const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
  const currentEmail = getCurrentUserEmail();
  if (legacy && currentEmail) {
    const normalized = normalizeEmail(currentEmail);
    const currentBucket = users[normalized];
    const currentHasHours = (currentBucket?.workHours?.length ?? 0) > 0;
    if (!currentHasHours) {
      users[normalized] = safeParseUserData(legacy);
    }
    writeUsersData(users);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  }
  return users;
};

const readData = (): LocalDataShape => {
  const currentEmail = getCurrentUserEmail();
  if (!currentEmail) return defaultData;
  const users = readUsersData();
  const normalized = normalizeEmail(currentEmail);
  if (users[normalized]) return users[normalized];

  // Recovery fallback: clone the richest existing bucket so old data remains visible.
  const buckets = Object.values(users);
  const dataBuckets = buckets.filter((bucket) => (bucket.workHours?.length ?? 0) > 0);
  if (dataBuckets.length > 0) {
    const bestBucket = dataBuckets.sort(
      (a, b) => (b.workHours?.length ?? 0) - (a.workHours?.length ?? 0),
    )[0];
    users[normalized] = bestBucket;
    writeUsersData(users);
    return users[normalized];
  }

  return defaultData;
};

const writeData = (data: LocalDataShape) => {
  const currentEmail = getCurrentUserEmail();
  if (!currentEmail) return;
  const users = readUsersData();
  users[normalizeEmail(currentEmail)] = data;
  writeUsersData(users);
};

export const getSettings = (): UserSettings => readData().settings;

export const saveSettings = (settings: UserSettings) => {
  const data = readData();
  writeData({ ...data, settings });
  void pushSettings(settings, data.profile.firstName);
};

const FOOD_LABEL_KEYWORDS = ["אוכל", "ארוח", "מזון", "food", "meal", "כרטיס אוכל"];
/** True if a manual addition/deduction label looks food-related — used to keep the food-tracking
 * feature as the single source of truth once it's turned on, instead of double-counting. */
export const isFoodRelatedLabel = (label: string): boolean => {
  const normalized = label.toLowerCase();
  return FOOD_LABEL_KEYWORDS.some((kw) => normalized.includes(kw.toLowerCase()));
};

/**
 * Turns food-card tracking on (or reconfigures it) and — since the dedicated food system is now
 * the single source of truth — strips any food-related manual "addition" line the user may have
 * created before this feature existed, so the same money isn't counted twice.
 */
export const enableFoodTracking = (hasCard: boolean, monthlyAmount: number, dailyCap: number): UserSettings => {
  const data = readData();
  const settings: UserSettings = {
    ...data.settings,
    food_card_enabled: true,
    food_card_has_card: hasCard,
    food_card_monthly_amount: monthlyAmount,
    food_card_daily_cap: dailyCap,
    fixed_components: (data.settings.fixed_components || []).filter((c) => !isFoodRelatedLabel(c.label)),
  };
  writeData({ ...data, settings });
  void pushSettings(settings, data.profile.firstName);
  return settings;
};

export const getProfileFirstName = (): string => readData().profile.firstName || "WorkTrack";

export const setProfileFirstName = (firstName: string) => {
  const data = readData();
  const trimmed = firstName?.trim() || "WorkTrack";
  writeData({
    ...data,
    profile: {
      firstName: trimmed,
    },
  });
  void pushSettings(data.settings, trimmed);
};

export const getWorkHoursForMonth = (year: number, month: number): WorkHour[] => {
  const data = readData();
  const startDate = localDateKey(year, month, 1);
  const endDate = localDateKey(year, month, new Date(year, month + 1, 0).getDate());
  return data.workHours
    .filter((w) => w.date >= startDate && w.date <= endDate)
    .sort((a, b) => a.date.localeCompare(b.date));
};

export const getWorkHoursForYear = (year: number): WorkHour[] => {
  const data = readData();
  const startDate = `${year}-01-01`;
  const endDate = `${year}-12-31`;
  return data.workHours
    .filter((w) => w.date >= startDate && w.date <= endDate)
    .sort((a, b) => a.date.localeCompare(b.date));
};

const WEEKDAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** Scheduled target hours for the weekday a given yyyy-MM-dd date string falls on. */
export const getDailyTargetHoursForDate = (dateStr: string, settings: UserSettings): number => {
  // Part-time has no fixed weekly schedule at all — only a monthly hours goal — so there's never a
  // per-day target to exceed. This also means every worked hour is "regular" (no overtime tiers);
  // see computeRawMonthPay's useOvertime.
  if (settings.employment_type === "part_time") return 0;
  const date = new Date(`${dateStr}T00:00:00`);
  const weekday = WEEKDAY_KEYS[date.getDay()];
  // A day not scheduled as a work day has a 0 target — any hours worked on it are entirely
  // overtime (e.g. a one-time shift on a normally-off day), regardless of hours_per_day's value.
  if (!settings.work_days[weekday]) return 0;
  return settings.hours_per_day[weekday] || 0;
};

/**
 * The effective hourly rate to use for a given month. In "hourly" mode this is just hourly_rate.
 * In "cap" mode, the monthly salary_cap_amount is divided by that month's total scheduled regular
 * hours (per work_days/hours_per_day) — so working exactly the schedule earns exactly the cap, and
 * any hours beyond the daily target still count as overtime (paid extra, uncapped) as usual.
 */
export const computeEffectiveHourlyRateForMonth = (year: number, month: number, settings: UserSettings): number => {
  if (settings.salary_mode !== "cap") return settings.hourly_rate || 0;
  const cap = settings.salary_cap_amount || 0;
  if (cap <= 0) return 0;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  let totalScheduledHours = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    totalScheduledHours += getDailyTargetHoursForDate(dateStr, settings);
  }
  if (totalScheduledHours <= 0) return 0;
  return cap / totalScheduledHours;
};

/** Like getDailyTargetHoursForDate, but returns the evening-shift target when that specific entry is marked evening. */
export const getEffectiveDailyTarget = (dateStr: string, entry: WorkHour | undefined, settings: UserSettings): number => {
  if (entry?.evening && settings.evening_shift_enabled) {
    return settings.evening_shift_hours || 0;
  }
  return getDailyTargetHoursForDate(dateStr, settings);
};

/**
 * The hours a day actually counts for. Single source of truth used by every display and by
 * payroll, so a stale stored `hours_worked` can never leak through.
 *
 * A "worked" day that has a clock-in but no clock-out is still in progress and counts as 0 —
 * its final duration isn't known until the shift is closed. (A worked day with neither time is
 * treated as a manual entry and keeps its stored value.)
 */
/** Hours between two "HH:MM" strings, never negative. */
export const calcHoursBetween = (start: string | null | undefined, end: string | null | undefined): number => {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  return Math.max(0, (eh * 60 + em - (sh * 60 + sm)) / 60);
};

export const getCountedHours = (entry: WorkHour | undefined): number => {
  if (!entry) return 0;
  if (entry.dayParts && entry.dayParts.length > 0) {
    return entry.dayParts.reduce((sum, p) => sum + (p.hours || 0), 0);
  }
  const status = entry.status || "worked";
  if (status === "worked" && entry.start_time && !entry.end_time) {
    // Currently mid-shift: count whatever earlier segments already completed today, but not the
    // segment still running (matches the existing "in-progress counts as 0 more" behavior).
    if (entry.segments && entry.segments.length > 1) {
      return entry.segments.slice(0, -1).reduce((sum, seg) => sum + calcHoursBetween(seg.start, seg.end), 0);
    }
    return 0;
  }
  return Number(entry.hours_worked || 0);
};

/**
 * Fractional days of vacation/sick used within a calendar year, from:
 *  - status entries of that type (weighted by their fraction: full/3-4/half), regardless of paid/unpaid, and
 *  - "worked" days whose shortfall was explicitly marked as covered by that leave type.
 *
 * A day scheduled for the future (e.g. it's the 15th and vacation is booked for the 25th) is NOT
 * deducted from the balance yet — it only counts once that specific day actually arrives, so the
 * balance right now always reflects only what's genuinely been used so far.
 */
export const computeLeaveUsage = (year: number, type: "vacation" | "sick", settings: UserSettings, asOfDate: Date = new Date(), excludeDate?: string): number => {
  const entries = getWorkHoursForYear(year);
  const asOfDateKey = `${asOfDate.getFullYear()}-${String(asOfDate.getMonth() + 1).padStart(2, "0")}-${String(asOfDate.getDate()).padStart(2, "0")}`;
  let used = 0;
  for (const w of entries) {
    if (w.date > asOfDateKey || w.date === excludeDate) continue;
    if (w.dayParts && w.dayParts.length > 0) {
      const target = getEffectiveDailyTarget(w.date, w, settings);
      if (target <= 0) continue;
      for (const p of w.dayParts) {
        // An unpaid slice (e.g. the exact excess of a balance-overflow split) was never actually
        // granted from the balance, so it must not reduce it — only its paid slice does. Otherwise
        // choosing "unpaid" would push the balance negative exactly like choosing "go negative"
        // would, defeating the entire point of offering both as separate choices.
        if (p.category === type && p.paid !== false) used += Math.min(1, Math.max(0, (p.hours || 0) / target));
      }
      continue;
    }
    if (w.status === type && w.paid !== false) {
      used += effectiveDayFraction(w, getEffectiveDailyTarget(w.date, w, settings));
    } else if (type === "vacation" && w.status === "holiday" && w.remainderPaid !== false) {
      used += 1 - effectiveDayFraction(w, getEffectiveDailyTarget(w.date, w, settings));
    } else if ((w.status === "worked" || !w.status) && w.deficitCoveredBy === type) {
      const target = getEffectiveDailyTarget(w.date, w, settings);
      if (target > 0) {
        const shortfall = Math.max(0, target - getCountedHours(w));
        used += Math.min(1, shortfall / target);
      }
    }
  }
  // Month-behind shortfalls: the days the following month's accrual covers (instead of being deducted from
  // pay) are consumed from that month's balance, so they can't be spent a second time.
  if (settings.shortfall_payout_month === "next") {
    for (let m = 0; m < 12; m++) {
      if (new Date(year, m, 1) > asOfDate) break;
      const prev = new Date(year, m - 1, 1);
      used += leaveCarryOfMonth(prev.getFullYear(), prev.getMonth(), type, settings).coveredDays;
    }
  }
  return used;
};

/** One day (or day-slice) where vacation/sick coverage fell short and the shortfall reduced pay
 * instead of the balance — the exact reason source: computeUnpaidLeaveDeductions. */
export interface UnpaidLeaveDeduction {
  date: string;
  type: "vacation" | "sick";
  /** Hours of that day/slice that went unpaid. */
  unpaidHours: number;
  /** Same amount expressed as a fraction of that day's own target (e.g. 0.23 = just under 1/4 day). */
  unpaidDays: number;
  /** ₪ actually lost — unpaidHours × that month's effective hourly rate. */
  amount: number;
}

/**
 * Every real ₪ deduction this month caused by vacation/sick coverage falling short of what was
 * requested — whether because the balance ran out entirely (a plain unpaid day/holiday-remainder)
 * or only partially (a "יום מגוון" day split between a paid slice, covered by whatever balance was
 * left, and an unpaid slice for the exact excess — see QuickDayMarkModal's overflow-split flow).
 * One line per day/slice, so the user can see exactly which date cost how much and why — this is
 * the same accounting computeRawMonthPay's unpaidLeaveDays already folds into net pay, just broken
 * out per day instead of summed into one month-wide total.
 */
export const computeUnpaidLeaveDeductions = (year: number, month: number, settings: UserSettings): UnpaidLeaveDeduction[] => {
  const entries = getWorkHoursForMonth(year, month);
  const baseRate = computeEffectiveHourlyRateForMonth(year, month, settings);
  const results: UnpaidLeaveDeduction[] = [];
  const push = (date: string, type: "vacation" | "sick", unpaidHours: number, target: number) => {
    if (unpaidHours <= 0.001 || target <= 0) return;
    results.push({ date, type, unpaidHours, unpaidDays: unpaidHours / target, amount: unpaidHours * baseRate });
  };
  for (const w of entries) {
    const target = getEffectiveDailyTarget(w.date, w, settings);
    if (w.dayParts && w.dayParts.length > 0) {
      for (const p of w.dayParts) {
        if ((p.category === "vacation" || p.category === "sick") && p.paid === false) {
          push(w.date, p.category, p.hours || 0, target);
        }
      }
      continue;
    }
    const plainUnpaid = getPlainUnpaidHours(w, target);
    if (plainUnpaid > 0) push(w.date, w.status === "holiday" ? "vacation" : (w.status as "vacation" | "sick"), plainUnpaid, target);
  }
  return results.sort((a, b) => a.date.localeCompare(b.date));
};

/**
 * Hours of a plain (non-"יום מגוון") leave day that went unpaid — the whole request of an unpaid
 * vacation/sick day, or the declined remainder of a partial holiday. 0 for everything else.
 */
export const getPlainUnpaidHours = (w: WorkHour, target: number): number => {
  if (w.dayParts && w.dayParts.length > 0) return 0;
  if ((w.status === "vacation" || w.status === "sick") && w.paid === false) {
    return w.leaveHours !== undefined ? w.leaveHours : fractionMultiplier(w.fraction) * target;
  }
  if (w.status === "holiday" && w.remainderPaid === false) return Math.max(0, target - effectiveDayFraction(w, target) * target);
  return 0;
};

/** The hours a day REPRESENTS for display: counted (paid) hours plus any unpaid leave hours, so an
 * unpaid sick day still reads "9:00" with a separate unpaid note instead of a misleading "0:00". */
export const getDisplayHours = (w: WorkHour, target: number): number => getCountedHours(w) + getPlainUnpaidHours(w, target);

/**
 * Leave days still available for a given date, in days (negative = already overdrawn). Accrual is
 * measured as of that date (or today, for a past date) and usage excludes the day being edited, so
 * re-saving an existing day never double-counts itself against its own balance.
 */
export const getLeaveBalanceRemaining = (type: "vacation" | "sick", settings: UserSettings, forDate: string): number => {
  const today = new Date();
  const d = new Date(`${forDate}T00:00:00`);
  const asOf = d > today ? d : today;
  const annual = type === "vacation" ? settings.annual_vacation_days || 0 : settings.annual_sick_days || 0;
  const method = type === "vacation" ? settings.vacation_accrual_method : settings.sick_accrual_method;
  const accrued = computeCumulativeAccrued(annual, method, settings.employment_start_date, asOf);
  const used = computeCumulativeLeaveUsage(type, settings, today, forDate);
  return accrued - used;
};

/**
 * Days accrued so far this calendar year, prorated for a mid-year employment start and
 * (for monthly accrual) prorated for the current date within the year.
 */
export const computeAccruedDays = (
  annualDays: number,
  method: AccrualMethod | undefined,
  employmentStartDate: string | null | undefined,
  year: number,
  asOfDate: Date = new Date(),
): number => {
  const yearStart = new Date(year, 0, 1);
  const yearEnd = new Date(year, 11, 31);
  const effectiveStart = employmentStartDate ? new Date(`${employmentStartDate}T00:00:00`) : yearStart;
  const start = effectiveStart > yearStart ? effectiveStart : yearStart;
  if (start > yearEnd) return 0;

  const monthsInYear = 12;
  // Whole months remaining in the year from `start` (used to prorate a mid-year start).
  const startMonthsRemaining = monthsInYear - start.getMonth() - (start.getDate() > 1 ? 1 : 0);
  const proratedAnnual = employmentStartDate && start.getFullYear() === year
    ? annualDays * (Math.max(0, startMonthsRemaining) / monthsInYear)
    : annualDays;

  if (method === "monthly") {
    const cappedAsOf = asOfDate > yearEnd ? yearEnd : asOfDate;
    if (cappedAsOf < start) return 0;
    // The current in-progress month is credited immediately, same as a real payslip.
    const monthsElapsed = Math.min(
      monthsInYear,
      Math.max(0, (cappedAsOf.getFullYear() - start.getFullYear()) * 12 + (cappedAsOf.getMonth() - start.getMonth()) + 1),
    );
    const perMonth = annualDays / monthsInYear;
    return +(perMonth * monthsElapsed).toFixed(3);
  }

  // Lump sum: the full (possibly prorated) annual amount is available from the start date.
  return +proratedAnnual.toFixed(3);
};

/**
 * Running leave balance since employment started — does NOT reset every Jan 1. Each calendar
 * year still accrues its own quota (prorated for a mid-year start, monthly or lump-sum per that
 * year's method), but unused days simply carry into the next year and keep piling up.
 */
export const computeCumulativeAccrued = (
  annualDays: number,
  method: AccrualMethod | undefined,
  employmentStartDate: string | null | undefined,
  asOfDate: Date = new Date(),
): number => {
  if (!annualDays) return 0;
  const start = employmentStartDate ? new Date(`${employmentStartDate}T00:00:00`) : new Date(asOfDate.getFullYear(), 0, 1);
  if (asOfDate < start) return 0;

  if (method === "monthly") {
    // One continuous timeline (not decomposed per calendar year) so a month that straddles a
    // Dec→Jan boundary is still credited correctly. The current in-progress month is credited
    // immediately (matches a real payslip, which shows the current month's accrual right away) —
    // EXCEPT the very first month of employment, which only ever gets a share of that month's
    // accrual proportional to how many of its days actually fall on/after the start date (starting
    // mid-month means you didn't earn leave for the days before you started).
    const perMonth = annualDays / 12;
    const daysInStartMonth = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
    const firstMonthFraction = (daysInStartMonth - start.getDate() + 1) / daysInStartMonth;
    const monthsSinceStart = (asOfDate.getFullYear() - start.getFullYear()) * 12 + (asOfDate.getMonth() - start.getMonth());
    if (monthsSinceStart <= 0) {
      // Still within the first calendar month of employment.
      return +(perMonth * firstMonthFraction).toFixed(3);
    }
    // First (prorated) month + every full month since, including the current in-progress one.
    return +(perMonth * firstMonthFraction + perMonth * monthsSinceStart).toFixed(3);
  }

  // Lump sum: each calendar year re-grants its (possibly prorated) full quota immediately at
  // the start of that year, so this part still walks year by year.
  let total = 0;
  for (let y = start.getFullYear(); y <= asOfDate.getFullYear(); y++) {
    const yearEnd = new Date(y, 11, 31, 23, 59, 59, 999);
    const capped = y === asOfDate.getFullYear() ? asOfDate : yearEnd;
    total += computeAccruedDays(annualDays, "lump_sum", employmentStartDate, y, capped);
  }
  return +total.toFixed(3);
};

/**
 * A one-line congratulatory message when today is exactly a work-anniversary milestone (1/3/6
 * months, then every full year), or null on any other day. Uses calendar-accurate month/year
 * arithmetic (not a fixed day count) so a start date late in a month still lands on the right day.
 */
export const getMilestoneMessageForToday = (settings: UserSettings, today: Date = new Date()): string | null => {
  if (!settings.employment_start_date) return null;
  const start = new Date(`${settings.employment_start_date}T00:00:00`);
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  const monthMessages: Record<number, string> = {
    1: "איזה כיף — עברת חודש שלם בעבודה הזו! תמשיך ככה 💪",
    3: "3 חודשים כבר מאחוריך. את/ה ממש מתבסס/ת כאן! 🎉",
    6: "חצי שנה של עבודה — ההתמדה שלך מרשימה. יאללה קדימה! ✨",
  };
  for (const months of Object.keys(monthMessages).map(Number)) {
    const anniv = new Date(start.getFullYear(), start.getMonth() + months, start.getDate());
    if (sameDay(anniv, t)) return monthMessages[months];
  }

  const years = t.getFullYear() - start.getFullYear();
  if (years >= 1) {
    const anniv = new Date(start.getFullYear() + years, start.getMonth(), start.getDate());
    if (sameDay(anniv, t)) {
      return years === 1
        ? "שנה שלמה! כל הכבוד על ההתמדה — הישג יפה 🏆"
        : `${years} שנים באותו מקום! אתה ממשיך להתמיד ולהצליח 🌟`;
    }
  }
  return null;
};

/** Total vacation/sick days used since employment started, summed across every calendar year (no annual reset). */
export const computeCumulativeLeaveUsage = (
  type: "vacation" | "sick",
  settings: UserSettings,
  asOfDate: Date = new Date(),
  excludeDate?: string,
): number => {
  const startYear = settings.employment_start_date ? new Date(`${settings.employment_start_date}T00:00:00`).getFullYear() : asOfDate.getFullYear();
  let total = 0;
  for (let y = startYear; y <= asOfDate.getFullYear(); y++) {
    total += computeLeaveUsage(y, "vacation" === type ? "vacation" : "sick", settings, asOfDate, excludeDate);
  }
  return +total.toFixed(3);
};

export interface VacationMinimumStatus {
  required: number;
  usedThisYear: number;
  remaining: number;
  met: boolean;
}

/**
 * Status against the workplace's mandatory minimum vacation days used per calendar year
 * (`settings.min_vacation_days_required`), prorated for a mid-year employment start just like
 * a lump-sum accrual. Returns null when no minimum is configured.
 */
export const computeVacationMinimumStatus = (settings: UserSettings, asOfDate: Date = new Date()): VacationMinimumStatus | null => {
  const min = settings.min_vacation_days_required || 0;
  if (min <= 0) return null;
  const year = asOfDate.getFullYear();
  const required = computeAccruedDays(min, "lump_sum", settings.employment_start_date, year);
  const usedThisYear = computeLeaveUsage(year, "vacation", settings);
  const remaining = Math.max(0, required - usedThisYear);
  return {
    required: +required.toFixed(2),
    usedThisYear: +usedThisYear.toFixed(2),
    remaining: +remaining.toFixed(2),
    met: usedThisYear >= required,
  };
};

const tierHourlyRate = (tier: OvertimeTier | undefined, baseRate: number): number => {
  if (!tier) return baseRate;
  return tier.rateType === "percent" ? baseRate * (tier.rateValue / 100) : tier.rateValue;
};

/**
 * Splits `overtimeHours` into 1-hour brackets, pricing the Nth bracket with `tiers[N]` (the last
 * configured tier keeps applying to every bracket beyond it). Called with a whole number of hours
 * when `overtime_round_hours` is on, or a fractional amount when the premium accrues from the
 * first minute past the target.
 */
const computeOvertimePay = (overtimeHours: number, baseRate: number, tiers: OvertimeTier[] | undefined): number => {
  if (overtimeHours <= 0) return 0;
  let remaining = overtimeHours;
  let pay = 0;
  let i = 0;
  while (remaining > 1e-9) {
    const portion = Math.min(remaining, 1);
    const tier = tiers && tiers.length ? tiers[Math.min(i, tiers.length - 1)] : undefined;
    pay += portion * tierHourlyRate(tier, baseRate);
    remaining -= portion;
    i += 1;
  }
  return pay;
};

export interface DayPayBreakdown {
  date: string;
  regularHours: number;
  overtimeHours: number;
  regularPay: number;
  overtimePay: number;
}

export interface MonthlyPayroll {
  regularHours: number;
  /** What actually counts toward THIS month's pay — equal to ownOvertimeHours unless
   * overtime_payout_month is "next", in which case this is last month's overtime instead. */
  overtimeHours: number;
  regularPay: number;
  overtimePay: number;
  /** What was actually worked as overtime THIS calendar month, regardless of which month's
   * payslip it's paid on — always accurate for "hours accrued this month" indicators. */
  ownOvertimeHours: number;
  ownOvertimePay: number;
  /** Base-rate value of the counted overtime hours / of this month's own overtime hours. */
  overtimeBasePay: number;
  ownOvertimeBasePay: number;
  /** This month's own missing hours / unpaid-leave cut, and what lands here from LAST month when shortfall_payout_month is "next". */
  shortfallOwnHours: number;
  shortfallOwnPay: number;
  unpaidLeaveOwnPay: number;
  shortfallCarry: ShortfallCarry;
  shortfallMode: "current" | "next";
  fixedComponentsTotal: number;
  deductionsTotal: number;
  netPay: number;
  daysWorked: number;
  /** Unpaid vacation/sick days this month (fractional). */
  unpaidLeaveDays: number;
  /** Unpaid "לא עובד" days this month (fractional) — not counted against vacation/sick balances. */
  unpaidOffDays: number;
  /** Paid "חג" days this month (fractional) — paid in full, not counted against vacation/sick balances. */
  holidayDays: number;
  perDay: DayPayBreakdown[];
  /** Statutory deductions (income tax, National Insurance, Health Insurance, pension, Keren Hishtalmut) — see src/lib/payrollTax.ts. */
  statutory: StatutoryPayrollResult;
  /**
   * Food allowance baked into salary (only when food_card_enabled && !food_card_has_card): the
   * monthly allowance is added to gross, and every reported meal expense this month is deducted —
   * mirroring the "remaining balance" the card path shows, but flowing through real payroll too.
   * Both are 0 whenever the user has a physical card (fully external) or food mode is off.
   */
  foodAllowanceAddition: number;
  foodExpenseDeduction: number;
}

/**
 * Full monthly payroll estimate: regular + overtime pay (split across the configured tiers),
 * plus fixed components, minus deductions. Unpaid leave/off days simply earn nothing for their
 * hours — which is itself the "cut" a hourly-rate employee would see. Holidays are always paid
 * in full and never touch the vacation/sick balances.
 */
interface RawMonthPay {
  regularHours: number;
  overtimeHours: number;
  regularPay: number;
  overtimePay: number;
  /** What the overtime hours would have paid at the plain base rate; overtimePay minus this is the premium alone. */
  overtimeBasePay: number;
  /** Hours short of the daily target on finished plain work days (leave-covered shortfalls excluded) and what they cost at the base rate. */
  shortfallHours: number;
  shortfallPay: number;
  daysWorked: number;
  unpaidLeaveDays: number;
  unpaidOffDays: number;
  holidayDays: number;
  perDay: DayPayBreakdown[];
}

/** The actual per-day work/leave accounting for one month, with no knowledge of the
 * overtime-payout-month setting — computeMonthlyPayroll below decides which month's overtime
 * pay actually counts. */
const computeRawMonthPay = (year: number, month: number, settings: UserSettings, entriesOverride?: WorkHour[]): RawMonthPay => {
  const entries = entriesOverride ?? getWorkHoursForMonth(year, month);
  const baseRate = computeEffectiveHourlyRateForMonth(year, month, settings);
  // Part-time has no daily target to exceed (getDailyTargetHoursForDate always returns 0 for it),
  // so overtime tiers never apply there — every hour worked is plain regular hourly pay.
  const useOvertime = settings.overtime_calc_enabled !== false && settings.employment_type !== "part_time";

  let regularHours = 0;
  let overtimeHours = 0;
  let regularPay = 0;
  let overtimePay = 0;
  let overtimeBasePay = 0;
  let shortfallHours = 0;
  const nowForShortfall = new Date();
  const todayKeyForShortfall = `${nowForShortfall.getFullYear()}-${String(nowForShortfall.getMonth() + 1).padStart(2, "0")}-${String(nowForShortfall.getDate()).padStart(2, "0")}`;
  let daysWorked = 0;
  let unpaidLeaveDays = 0;
  let unpaidOffDays = 0;
  let holidayDays = 0;
  const perDay: DayPayBreakdown[] = [];

  for (const w of entries) {
    if (w.dayParts && w.dayParts.length > 0) {
      // Generalizes the isOff branch below to N independent category-slices instead of one status:
      // each slice is accounted for on its own terms, and every paid slice (worked, holiday, or a
      // paid vacation/sick/off slice) is summed into one plain regular-pay total — a mixed day
      // never earns overtime, matching the older single-leave split-day flow.
      const target = getEffectiveDailyTarget(w.date, w, settings);
      let dayPaidHours = 0;
      let hasWorkedPart = false;
      let workedHoursTotal = 0;
      for (const p of w.dayParts) {
        const hours = p.hours || 0;
        if (hours <= 0) continue;
        if (p.category === "worked") {
          hasWorkedPart = true;
          workedHoursTotal += hours;
        } else if (p.category === "holiday") {
          dayPaidHours += hours;
          if (target > 0) holidayDays += Math.min(1, hours / target);
        } else if (p.category === "off") {
          if (target > 0) unpaidOffDays += Math.min(1, hours / target);
        } else if (p.paid === false) {
          if (target > 0) unpaidLeaveDays += Math.min(1, hours / target);
        } else {
          dayPaidHours += hours;
        }
      }
      if (workedHoursTotal > 0) {
        // A mixed day's worked hours never earn overtime by default (same precedent as the older
        // single-leave split-day flow) — EXCEPT when overtimeTargetHours is set (the "חול המועד"
        // work flow), whose reduced target is a real overtime threshold, not skipped entirely.
        if (w.overtimeTargetHours !== undefined && useOvertime) {
          const rawOvertime = Math.max(0, workedHoursTotal - w.overtimeTargetHours);
          const dayOvertime = settings.overtime_round_hours ? Math.floor(rawOvertime + 1e-9) : rawOvertime;
          const dayRegular = workedHoursTotal - dayOvertime;
          const dayRegularPay = dayRegular * baseRate;
          const dayOvertimePay = computeOvertimePay(dayOvertime, baseRate, settings.overtime_tiers);
          regularHours += dayRegular;
          overtimeHours += dayOvertime;
          regularPay += dayRegularPay;
          overtimePay += dayOvertimePay;
          overtimeBasePay += dayOvertime * baseRate;
          perDay.push({ date: w.date, regularHours: dayRegular, overtimeHours: dayOvertime, regularPay: dayRegularPay, overtimePay: dayOvertimePay });
        } else {
          dayPaidHours += workedHoursTotal;
        }
      }
      if (dayPaidHours > 0) {
        regularHours += dayPaidHours;
        regularPay += dayPaidHours * baseRate;
      }
      if (hasWorkedPart) daysWorked += 1;
      continue;
    }
    const isOff = w.status === "sick" || w.status === "vacation" || w.status === "holiday" || w.status === "off";
    if (isOff) {
      // hours_worked always gets paid, whatever it represents: a fully paid leave day's target
      // hours, just the genuinely-clocked "worked portion" of a day signed off into leave partway
      // through (always paid, regardless of whether the leave portion itself is), or 0 for a plain
      // unpaid leave/off day. The unpaid/holiday bookkeeping below is entirely separate from pay.
      let hours = Number(w.hours_worked || 0);
      if (w.status === "holiday") {
        // A holiday is always paid for its own share of the day; the rest of a partial holiday is a
        // paid vacation remainder unless declined (remainderPaid === false). Computed here from the
        // fractions instead of trusting a stored hours_worked, which older saves (e.g. from the day
        // editor) could leave covering only the holiday half.
        const holidayTarget = getEffectiveDailyTarget(w.date, w, settings);
        const f = effectiveDayFraction(w, holidayTarget);
        const clocked = w.start_time && w.end_time ? calcHoursBetween(w.start_time, w.end_time) : 0;
        hours = clocked + f * holidayTarget + (w.remainderPaid === false ? 0 : (1 - f) * holidayTarget);
      }
      if (hours > 0) {
        regularHours += hours;
        regularPay += hours * baseRate;
      }
      const offTarget = getEffectiveDailyTarget(w.date, w, settings);
      if (w.status === "holiday") {
        holidayDays += effectiveDayFraction(w, offTarget);
        // A partial-day holiday's remainder is automatically a vacation-day request for the
        // rest of the day — paid (its hours are already folded into hours_worked/regularPay
        // above) and deducted from the vacation balance via computeLeaveUsage, or declined and
        // unpaid/excluded from salary here, same as any other unpaid leave day.
        if (w.remainderPaid === false) {
          unpaidLeaveDays += 1 - effectiveDayFraction(w, offTarget);
        }
      } else if (w.paid === false) {
        if (w.status === "off") {
          unpaidOffDays += effectiveDayFraction(w, offTarget);
        } else {
          unpaidLeaveDays += effectiveDayFraction(w, offTarget);
        }
      }
      continue;
    }
    const worked = getCountedHours(w);
    if (worked <= 0) continue;
    const target = getEffectiveDailyTarget(w.date, w, settings);
    const rawOvertime = useOvertime ? Math.max(0, worked - target) : 0;
    // Round-hours mode: only whole completed hours past the target earn the premium — the
    // leftover fraction is paid at the regular rate instead of proportionally.
    const dayOvertime = useOvertime && settings.overtime_round_hours ? Math.floor(rawOvertime + 1e-9) : rawOvertime;
    const dayRegular = worked - dayOvertime;
    // An evening shift can carry its own percentage on every hour and one flat percentage on its overtime.
    const eveningOn = !!w.evening && !!settings.evening_shift_enabled;
    const eveningRate = eveningOn && settings.evening_shift_rate_percent ? settings.evening_shift_rate_percent / 100 : 1;
    const dayRegularPay = dayRegular * baseRate * eveningRate;
    const dayOvertimePay =
      eveningOn && settings.evening_shift_overtime_rate_percent
        ? dayOvertime * baseRate * (settings.evening_shift_overtime_rate_percent / 100)
        : computeOvertimePay(dayOvertime, baseRate, settings.overtime_tiers);
    // A finished day that fell short of its target (and wasn't covered by vacation/sick) is a shortfall.
    if ((w.end_time || w.date < todayKeyForShortfall) && w.deficitCoveredBy === undefined && target > worked) shortfallHours += target - worked;

    regularHours += dayRegular;
    overtimeHours += dayOvertime;
    regularPay += dayRegularPay;
    overtimePay += dayOvertimePay;
    overtimeBasePay += dayOvertime * baseRate;
    daysWorked += 1;
    perDay.push({ date: w.date, regularHours: dayRegular, overtimeHours: dayOvertime, regularPay: dayRegularPay, overtimePay: dayOvertimePay });
  }

  return { regularHours, overtimeHours, regularPay, overtimePay, overtimeBasePay, shortfallHours, shortfallPay: shortfallHours * baseRate, daysWorked, unpaidLeaveDays, unpaidOffDays, holidayDays, perDay };
};

/** Unpaid vacation/sick days taken in one month, as settled on the NEXT month's payslip. */
export interface LeaveCarry {
  /** Unpaid days that month had. */
  unpaidDays: number;
  /** Days of those that the vacation/sick days accrued in between cover (so they are not deducted). */
  coveredDays: number;
  /** Days that actually come off the next payslip. */
  deductedDays: number;
  /** The same, in hours. */
  deductedHours: number;
  /** ₪ the unpaid days would have cost in their own month. */
  unpaidAmount: number;
  /** ₪ that actually comes off the next payslip. */
  deductedAmount: number;
}

export interface ShortfallCarry {
  shortfallHours: number;
  shortfallPay: number;
  vacation: LeaveCarry;
  sick: LeaveCarry;
  /** Vacation + sick ₪ that come off this month's payslip from last month. */
  leaveDeductedTotal: number;
}

const EMPTY_LEAVE_CARRY: LeaveCarry = { unpaidDays: 0, coveredDays: 0, deductedDays: 0, deductedHours: 0, unpaidAmount: 0, deductedAmount: 0 };
const EMPTY_SHORTFALL_CARRY: ShortfallCarry = { shortfallHours: 0, shortfallPay: 0, vacation: EMPTY_LEAVE_CARRY, sick: EMPTY_LEAVE_CARRY, leaveDeductedTotal: 0 };

/** Days of this leave type that accrue in one calendar month (0 for a lump-sum accrual: nothing new arrives in between). */
const monthlyAccrualDays = (type: "vacation" | "sick", settings: UserSettings): number => {
  const annual = type === "vacation" ? settings.annual_vacation_days || 0 : settings.annual_sick_days || 0;
  const method = type === "vacation" ? settings.vacation_accrual_method : settings.sick_accrual_method;
  return method === "monthly" ? annual / 12 : 0;
};

/** The unpaid days of (year, month) of one type, net of what the following month's accrual covers. */
const leaveCarryOfMonth = (year: number, month: number, type: "vacation" | "sick", settings: UserSettings): LeaveCarry => {
  const items = computeUnpaidLeaveDeductions(year, month, settings).filter((d) => d.type === type);
  if (items.length === 0) return EMPTY_LEAVE_CARRY;
  const unpaidDays = items.reduce((sum, d) => sum + d.unpaidDays, 0);
  const unpaidAmount = items.reduce((sum, d) => sum + d.amount, 0);
  const deductedDays = Math.max(0, unpaidDays - monthlyAccrualDays(type, settings));
  const ratio = unpaidDays > 0 ? deductedDays / unpaidDays : 0;
  const unpaidHours = items.reduce((sum, d) => sum + d.unpaidHours, 0);
  return { unpaidDays, coveredDays: unpaidDays - deductedDays, deductedDays, deductedHours: unpaidHours * ratio, unpaidAmount, deductedAmount: unpaidAmount * ratio };
};

/** What lands on (year, month)'s payslip from the previous month. All zeros unless shortfall_payout_month is "next". */
export const computeShortfallCarry = (year: number, month: number, settings: UserSettings): ShortfallCarry => {
  if (settings.shortfall_payout_month !== "next") return EMPTY_SHORTFALL_CARRY;
  const prev = new Date(year, month - 1, 1);
  const py = prev.getFullYear();
  const pm = prev.getMonth();
  const prevRaw = computeRawMonthPay(py, pm, settings);
  const vacation = leaveCarryOfMonth(py, pm, "vacation", settings);
  const sick = leaveCarryOfMonth(py, pm, "sick", settings);
  return { shortfallHours: prevRaw.shortfallHours, shortfallPay: prevRaw.shortfallPay, vacation, sick, leaveDeductedTotal: vacation.deductedAmount + sick.deductedAmount };
};

/**
 * Month-behind shortfalls: this month's own missing hours and unpaid leave are added back to its regular
 * pay (they come off next month instead), and last month's come off now. Regular pay is untouched when
 * the setting is off.
 */
const applyShortfallMode = (year: number, month: number, settings: UserSettings, raw: RawMonthPay) => {
  const mode: "current" | "next" = settings.shortfall_payout_month === "next" ? "next" : "current";
  const unpaidLeaveOwnPay = computeUnpaidLeaveDeductions(year, month, settings).reduce((sum, d) => sum + d.amount, 0);
  const carry = computeShortfallCarry(year, month, settings);
  const regularPay = mode === "next" ? raw.regularPay + raw.shortfallPay + unpaidLeaveOwnPay - carry.shortfallPay - carry.leaveDeductedTotal : raw.regularPay;
  return { mode, carry, unpaidLeaveOwnPay, regularPay };
};

/** Gross pay one single day earned (regular + overtime), using exactly the same per-day accounting
 * as the monthly payroll — so a daily feed and the month total can never disagree. */
export const computeDayPay = (w: WorkHour, settings: UserSettings): { pay: number; overtimePay: number } => {
  const d = new Date(`${w.date}T00:00:00`);
  const raw = computeRawMonthPay(d.getFullYear(), d.getMonth(), settings, [w]);
  return { pay: raw.regularPay + raw.overtimePay, overtimePay: raw.overtimePay };
};

export const computeMonthlyPayroll = (year: number, month: number, settings: UserSettings, entriesOverride?: WorkHour[]): MonthlyPayroll => {
  const raw = computeRawMonthPay(year, month, settings, entriesOverride);
  const { daysWorked, unpaidLeaveDays, unpaidOffDays, holidayDays, perDay, regularHours } = raw;
  const sf = applyShortfallMode(year, month, settings, raw);
  const regularPay = sf.regularPay;
  let { overtimeHours, overtimePay, overtimeBasePay } = raw;

  // Some workplaces pay overtime worked in month N on the payslip for month N+1 instead of N's
  // own payslip — this month's own overtime moves out (it'll count next month instead), and last
  // month's overtime moves in. Regular hours/pay and the attendance figures above are unaffected.
  if (settings.overtime_payout_month === "next") {
    const prevMonthDate = new Date(year, month - 1, 1);
    const prevRaw = computeRawMonthPay(prevMonthDate.getFullYear(), prevMonthDate.getMonth(), settings);
    overtimeHours = prevRaw.overtimeHours;
    overtimePay = prevRaw.overtimePay;
    overtimeBasePay = prevRaw.overtimeBasePay;
  }

  const fixedComponentsTotal = (settings.fixed_components || []).reduce((s, c) => s + (c.amount || 0), 0);
  const deductionsTotal = (settings.deductions || []).reduce((s, d) => s + (d.amount || 0), 0);

  // Statutory deductions are recalculated from the FULL cumulative gross for the month so far —
  // never per-day — so crossing a tax/NI bracket mid-month only changes the marginal slice above it.
  const grossForTax = regularPay + overtimePay + fixedComponentsTotal;
  const statutory = calculateStatutoryPayroll(
    grossForTax,
    {
      taxCreditPoints: settings.tax_credit_points ?? 2.25,
      deductionMode: settings.statutory_deduction_mode ?? "manual",
      manualIncomeTax: settings.manual_income_tax,
      manualNationalInsurance: settings.manual_national_insurance,
      manualHealthInsurance: settings.manual_health_insurance,
      pensionEnabled: !!settings.pension_enabled,
      pensionEmployeeRate: (settings.pension_employee_rate ?? 6) / 100,
      pensionableBase: settings.pension_base_mode ?? "full",
      pensionableCustomAmount: settings.pension_custom_base,
      trainingFundEnabled: !!settings.training_fund_enabled,
      trainingFundEmployeeRate: (settings.training_fund_employee_rate ?? 2.5) / 100,
      trainingFundBase: settings.training_fund_base_mode ?? "full",
      trainingFundCustomAmount: settings.training_fund_custom_base,
    },
    year,
  );

  const foodBakedIntoSalary = !!settings.food_card_enabled && !settings.food_card_has_card;
  const foodAllowanceAddition = foodBakedIntoSalary ? settings.food_card_monthly_amount || 0 : 0;
  const foodExpenseDeduction = foodBakedIntoSalary
    ? getFoodEntriesForMonth(year, month).reduce((s, e) => s + (e.cardAmount || 0) + (e.personalTopUp || 0), 0)
    : 0;

  const netPay =
    regularPay +
    overtimePay +
    fixedComponentsTotal -
    deductionsTotal -
    statutory.totalStatutoryDeductions +
    foodAllowanceAddition -
    foodExpenseDeduction;

  return {
    regularHours,
    overtimeHours,
    regularPay,
    overtimePay,
    ownOvertimeHours: raw.overtimeHours,
    ownOvertimePay: raw.overtimePay,
    overtimeBasePay,
    ownOvertimeBasePay: raw.overtimeBasePay,
    shortfallOwnHours: raw.shortfallHours,
    shortfallOwnPay: raw.shortfallPay,
    unpaidLeaveOwnPay: sf.unpaidLeaveOwnPay,
    shortfallCarry: sf.carry,
    shortfallMode: sf.mode,
    fixedComponentsTotal,
    deductionsTotal,
    netPay,
    daysWorked,
    unpaidLeaveDays,
    unpaidOffDays,
    holidayDays,
    perDay,
    statutory,
    foodAllowanceAddition,
    foodExpenseDeduction,
  };
};

/**
 * "שכר נטו נוכחי" — net pay as it actually stands right now, mid-month, instead of the full-month
 * forecast. Regular/overtime pay is already naturally "to date" (there's no data for days that
 * haven't happened yet). Flat monthly additions (fixed components, food allowance) and flat manual
 * deductions are prorated by how much of the month's scheduled work days have elapsed so far — a
 * ₪300 addition for the month becomes ₪300 × (scheduled work days so far / scheduled work days in
 * the month), rising day by day regardless of whether a given day was worked, vacation, or holiday
 * (it's a schedule-based proration, not a worked-days one — the addition is owed regardless).
 * Automatic statutory deductions already recompute correctly from the smaller to-date gross with no
 * extra work; manual ones are prorated the same way as the flat additions.
 */
export const computeCurrentMonthToDatePayroll = (year: number, month: number, settings: UserSettings): MonthlyPayroll => {
  const raw = computeRawMonthPay(year, month, settings);
  const { regularHours, daysWorked, unpaidLeaveDays, unpaidOffDays, holidayDays, perDay } = raw;
  const sf = applyShortfallMode(year, month, settings, raw);
  const regularPay = sf.regularPay;
  // Same overtime-payout rule as the full-month payroll: with a month-behind payout, the overtime that
  // counts toward THIS month is last month's, not what is being worked right now.
  let overtimeHours = raw.overtimeHours;
  let overtimePay = raw.overtimePay;
  let overtimeBasePay = raw.overtimeBasePay;
  if (settings.overtime_payout_month === "next") {
    const prev = new Date(year, month - 1, 1);
    const prevRaw = computeRawMonthPay(prev.getFullYear(), prev.getMonth(), settings);
    overtimeHours = prevRaw.overtimeHours;
    overtimePay = prevRaw.overtimePay;
    overtimeBasePay = prevRaw.overtimeBasePay;
  }

  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const today = new Date();
  const isCurrentMonth = today.getFullYear() === year && today.getMonth() === month;
  const lastDay = isCurrentMonth ? today.getDate() : daysInMonth;
  // Part-time has no weekly schedule to count scheduled work days against — prorate by plain
  // calendar days elapsed instead, so flat additions/deductions don't silently show as zero.
  let ratio: number;
  if (settings.employment_type === "part_time") {
    ratio = daysInMonth > 0 ? Math.min(1, lastDay / daysInMonth) : 0;
  } else {
    let scheduledInMonth = 0;
    let scheduledSoFar = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const weekday = new Date(year, month, d).toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
      if (settings.work_days[weekday]) {
        scheduledInMonth += 1;
        if (d <= lastDay) scheduledSoFar += 1;
      }
    }
    ratio = scheduledInMonth > 0 ? Math.min(1, scheduledSoFar / scheduledInMonth) : 0;
  }

  const fixedComponentsTotal = (settings.fixed_components || []).reduce((s, c) => s + (c.amount || 0), 0) * ratio;
  const deductionsTotal = (settings.deductions || []).reduce((s, d) => s + (d.amount || 0), 0) * ratio;

  const grossForTax = regularPay + overtimePay + fixedComponentsTotal;
  const statutory = calculateStatutoryPayroll(
    grossForTax,
    {
      taxCreditPoints: settings.tax_credit_points ?? 2.25,
      deductionMode: settings.statutory_deduction_mode ?? "manual",
      manualIncomeTax: (settings.manual_income_tax ?? 0) * ratio,
      manualNationalInsurance: (settings.manual_national_insurance ?? 0) * ratio,
      manualHealthInsurance: (settings.manual_health_insurance ?? 0) * ratio,
      pensionEnabled: !!settings.pension_enabled,
      pensionEmployeeRate: (settings.pension_employee_rate ?? 6) / 100,
      pensionableBase: settings.pension_base_mode ?? "full",
      pensionableCustomAmount: settings.pension_custom_base,
      trainingFundEnabled: !!settings.training_fund_enabled,
      trainingFundEmployeeRate: (settings.training_fund_employee_rate ?? 2.5) / 100,
      trainingFundBase: settings.training_fund_base_mode ?? "full",
      trainingFundCustomAmount: settings.training_fund_custom_base,
    },
    year,
  );

  const foodBakedIntoSalary = !!settings.food_card_enabled && !settings.food_card_has_card;
  const foodAllowanceAddition = foodBakedIntoSalary ? (settings.food_card_monthly_amount || 0) * ratio : 0;
  const foodExpenseDeduction = foodBakedIntoSalary
    ? getFoodEntriesForMonth(year, month).reduce((s, e) => s + (e.cardAmount || 0) + (e.personalTopUp || 0), 0)
    : 0;

  const netPay = regularPay + overtimePay + fixedComponentsTotal - deductionsTotal - statutory.totalStatutoryDeductions + foodAllowanceAddition - foodExpenseDeduction;

  return {
    regularHours,
    overtimeHours,
    regularPay,
    overtimePay,
    ownOvertimeHours: raw.overtimeHours,
    ownOvertimePay: raw.overtimePay,
    overtimeBasePay,
    ownOvertimeBasePay: raw.overtimeBasePay,
    shortfallOwnHours: raw.shortfallHours,
    shortfallOwnPay: raw.shortfallPay,
    unpaidLeaveOwnPay: sf.unpaidLeaveOwnPay,
    shortfallCarry: sf.carry,
    shortfallMode: sf.mode,
    fixedComponentsTotal,
    deductionsTotal,
    netPay,
    daysWorked,
    unpaidLeaveDays,
    unpaidOffDays,
    holidayDays,
    perDay,
    statutory,
    foodAllowanceAddition,
    foodExpenseDeduction,
  };
};

/**
 * computeMonthlyPayroll, but patched with a single CORRECTABLE_PAYROLL_FIELDS override for this
 * one month only — used to preview and apply a "fix just this month" choice from the payroll
 * reconciliation card without touching the user's real settings at all. `overrideField` outside
 * the allow-list is ignored (falls back to plain computeMonthlyPayroll) since it's never expected
 * to hold anything else, but a stray/legacy value must never silently patch an arbitrary field.
 */
/**
 * Patches `settings` with any number of CORRECTABLE_PAYROLL_FIELDS overrides at once — used to
 * preview and apply a full manual correction to a month's payroll (income tax, National Insurance,
 * Health Insurance, pension %, etc. all together) without touching the user's real settings.
 * A field outside the allow-list is ignored, since fieldOverrides is never expected to hold
 * anything else, but a stray/legacy value must never silently patch an arbitrary settings field.
 */
export const applyPayrollFieldOverrides = (settings: UserSettings, fieldOverrides: Partial<Record<string, number>> | undefined): UserSettings => {
  if (!fieldOverrides) return settings;
  const patched: UserSettings = { ...settings };
  let touchedManual = false;
  for (const [field, value] of Object.entries(fieldOverrides)) {
    if (value === undefined || !CORRECTABLE_PAYROLL_FIELDS.some((f) => f.id === field)) continue;
    (patched as unknown as Record<string, number>)[field] = value;
    if (field.startsWith("manual_")) touchedManual = true;
  }
  // The manual_* deduction fields only ever feed the calculation in "manual" mode — patch that
  // too for this preview, otherwise the override would silently have no effect.
  if (touchedManual && patched.statutory_deduction_mode !== "manual") {
    patched.statutory_deduction_mode = "manual";
  }
  return patched;
};

/** Folds a month's one-off extra additions/deductions directly into an already-computed payroll's
 * net (and gross, for additions) — applied as flat corrections, not re-run through statutory tax. */
export const applyPayrollExtras = (payroll: MonthlyPayroll, extraAdditions?: PayLineItem[], extraDeductions?: PayLineItem[]): MonthlyPayroll => {
  const addTotal = (extraAdditions || []).reduce((s, a) => s + (a.amount || 0), 0);
  const dedTotal = (extraDeductions || []).reduce((s, d) => s + (d.amount || 0), 0);
  if (addTotal === 0 && dedTotal === 0) return payroll;
  return {
    ...payroll,
    fixedComponentsTotal: payroll.fixedComponentsTotal + addTotal,
    deductionsTotal: payroll.deductionsTotal + dedTotal,
    netPay: payroll.netPay + addTotal - dedTotal,
  };
};

export const computeMonthlyPayrollWithOverride = (
  year: number,
  month: number,
  settings: UserSettings,
  overrideField: string | undefined,
  overrideValue: number | undefined,
): MonthlyPayroll => {
  if (!overrideField || overrideValue === undefined) return computeMonthlyPayroll(year, month, settings);
  return computeMonthlyPayroll(year, month, applyPayrollFieldOverrides(settings, { [overrideField]: overrideValue }));
};

/**
 * Like computeMonthlyPayroll, but for the CURRENT month projects every remaining day that has no
 * entry yet: a scheduled work day contributes its target hours at the regular rate (no overtime —
 * that's never predictable in advance), while an already-planned future entry (leave marked ahead
 * of time via Schedule, etc.) is left exactly as computeMonthlyPayroll already treats it. This
 * gives an accurate "what will actually be withheld this month" figure mid-month, instead of only
 * reflecting whatever's been logged so far. Past/other months return the plain actual payroll —
 * there's nothing left to project.
 */
export const computeProjectedMonthlyPayroll = (year: number, month: number, settings: UserSettings): MonthlyPayroll => {
  const today = new Date();
  const isCurrentMonth = today.getFullYear() === year && today.getMonth() === month;
  const actualEntries = getWorkHoursForMonth(year, month);
  if (!isCurrentMonth) return computeMonthlyPayroll(year, month, settings, actualEntries);

  const loggedDates = new Set(actualEntries.map((e) => e.date));
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const projectedEntries: WorkHour[] = [...actualEntries];

  // Today itself must never silently drop out of the forecast just because the shift isn't closed
  // yet — a day with no entry (hasn't clocked in) or an open shift with nothing completed so far
  // (clocked in, still working) is still assumed to become a normal paid day, exactly like every
  // other future day, until the user actually reports otherwise (clocks out with different hours,
  // or explicitly marks the day off/unpaid/leave). Only once that real outcome is known does the
  // real entry take over below.
  const todayDateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const todayEntry = actualEntries.find((e) => e.date === todayDateStr);
  const todayStillOpenWithNoProgress =
    !!todayEntry && (todayEntry.status === "worked" || !todayEntry.status) && !todayEntry.end_time && getCountedHours(todayEntry) === 0;
  if (!todayEntry || todayStillOpenWithNoProgress) {
    const target = getDailyTargetHoursForDate(todayDateStr, settings);
    if (target > 0) {
      const idx = projectedEntries.findIndex((e) => e.date === todayDateStr);
      const projectedToday: WorkHour = { date: todayDateStr, hours_worked: target, start_time: null, end_time: null, status: "worked" };
      if (idx >= 0) projectedEntries[idx] = projectedToday;
      else projectedEntries.push(projectedToday);
    }
  }

  for (let d = today.getDate() + 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (loggedDates.has(dateStr)) continue;
    const target = getDailyTargetHoursForDate(dateStr, settings);
    if (target > 0) {
      projectedEntries.push({ date: dateStr, hours_worked: target, start_time: null, end_time: null, status: "worked" });
    }
  }

  return computeMonthlyPayroll(year, month, settings, projectedEntries);
};

export const upsertWorkHour = (workHour: WorkHour) => {
  const data = readData();
  const idx = data.workHours.findIndex((w) => w.date === workHour.date);
  if (idx >= 0) {
    data.workHours[idx] = workHour;
  } else {
    data.workHours.push(workHour);
  }
  writeData(data);
  void pushWorkHour(workHour);
};

/** How far past the day's target an open shift may run before it is closed automatically. */
export const AUTO_CLOSE_OVERTIME_HOURS = 4;

const hmToMinutes = (t: string): number => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};
const minutesToHM = (mins: number): string =>
  `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;

/**
 * Closes clock-ins that were left open, so a day never stays unreported with the clock running.
 *
 * An open shift is closed when it has run more than AUTO_CLOSE_OVERTIME_HOURS past the day's
 * target (or, for an earlier date, simply because that day is over). The day is then reported as
 * exactly its target hours: the running segment's end is set to start + whatever is left of the
 * target. The user can edit the real times afterwards.
 *
 * A day marked allowLongOvertime is not closed while it is still today; once the day has passed
 * it is closed the same way. A day with no target at all (part-time with no planned hours) has
 * nothing to report, so it is left alone.
 *
 * Returns the dates that were closed.
 */
export const autoCloseOverrunShifts = (settings: UserSettings, now: Date = new Date()): string[] => {
  const data = readData();
  const today = localDateKey(now.getFullYear(), now.getMonth(), now.getDate());
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const closed: string[] = [];

  for (const entry of data.workHours) {
    const status = entry.status || "worked";
    if (status !== "worked" || !entry.start_time || entry.end_time || entry.dayParts) continue;
    if (entry.date > today) continue;

    const target = entry.oneTimePlannedHours || entry.overtimeTargetHours || getEffectiveDailyTarget(entry.date, entry, settings);
    if (!target || target <= 0) continue;

    const segments: NonNullable<WorkHour["segments"]> =
      entry.segments && entry.segments.length > 0
        ? entry.segments
        : [{ start: entry.start_time, end: null, evening: entry.evening }];
    const running = segments[segments.length - 1];
    const priorTotal = segments.slice(0, -1).reduce((s, seg) => s + calcHoursBetween(seg.start, seg.end), 0);
    const runningStart = hmToMinutes(running.start);

    const isPastDay = entry.date < today;
    if (!isPastDay) {
      if (entry.allowLongOvertime) continue;
      const elapsed = priorTotal + Math.max(0, nowMinutes - runningStart) / 60;
      if (elapsed <= target + AUTO_CLOSE_OVERTIME_HOURS) continue;
    }

    // End the running segment so the whole day adds up to the target (never past 23:59).
    const remainingMinutes = Math.max(0, Math.round((target - priorTotal) * 60));
    const end = minutesToHM(Math.min(runningStart + remainingMinutes, 23 * 60 + 59));
    const newSegments = segments.map((seg, i) => (i === segments.length - 1 ? { ...seg, end } : seg));
    const totalHours = newSegments.reduce((s, seg) => s + calcHoursBetween(seg.start, seg.end), 0);

    let updated: WorkHour;
    if (entry.overtimeTargetHours !== undefined) {
      // "חול המועד" day: close it the same way clocking out does — the work part plus the
      // automatic חג remainder of the normal daily target.
      const fullTarget = getEffectiveDailyTarget(entry.date, entry, settings);
      const holidayHours = Math.max(0, fullTarget - entry.overtimeTargetHours);
      updated = {
        ...entry,
        end_time: null,
        start_time: null,
        segments: undefined,
        status: undefined,
        hours_worked: totalHours + holidayHours,
        dayParts: [
          { id: "chm-worked", category: "worked", hours: totalHours, start: newSegments[0].start, end },
          { id: "chm-holiday", category: "holiday", hours: holidayHours },
        ],
      };
    } else {
      updated = { ...entry, end_time: end, hours_worked: totalHours, segments: newSegments };
    }
    upsertWorkHour(updated);
    closed.push(entry.date);
  }
  return closed;
};

export const deleteWorkHourByDate = (date: string) => {
  const data = readData();
  data.workHours = data.workHours.filter((w) => w.date !== date);
  writeData(data);
  void pushDeleteWorkHour(date);
};

export const clearMonthWorkHours = (year: number, month: number) => {
  const data = readData();
  const startDate = localDateKey(year, month, 1);
  const endDate = localDateKey(year, month, new Date(year, month + 1, 0).getDate());
  data.workHours = data.workHours.filter((w) => w.date < startDate || w.date > endDate);
  writeData(data);
  void pushDeleteWorkHoursRange(startDate, endDate);
};

// ---- Food card / meal-budget entries ----

export const getFoodEntriesForMonth = (year: number, month: number): FoodEntry[] => {
  const data = readData();
  const startDate = localDateKey(year, month, 1);
  const endDate = localDateKey(year, month, new Date(year, month + 1, 0).getDate());
  return (data.foodEntries || [])
    .filter((e) => e.date >= startDate && e.date <= endDate)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.time || "").localeCompare(b.time || ""));
};

export const addFoodEntry = (entry: FoodEntry) => {
  const data = readData();
  data.foodEntries = [...(data.foodEntries || []), entry];
  writeData(data);
  void pushFoodEntry(entry);
};

export const updateFoodEntry = (entry: FoodEntry) => {
  const data = readData();
  data.foodEntries = (data.foodEntries || []).map((e) => (e.id === entry.id ? entry : e));
  writeData(data);
  void pushFoodEntry(entry);
};

export const deleteFoodEntry = (id: string) => {
  const data = readData();
  data.foodEntries = (data.foodEntries || []).filter((e) => e.id !== id);
  writeData(data);
  void pushDeleteFoodEntry(id);
};

// ---- Month-end PDF archive (last 3 months, so the actual gross salary stays on record even
// though the live in-app forecast deliberately de-emphasizes it) ----

export const getPdfArchive = (): PdfArchiveEntry[] => {
  const data = readData();
  return (data.pdfArchive || []).slice().sort((a, b) => b.year - a.year || b.month - a.month);
};

/** Adds (or replaces) the archived payslip for a month, then trims to the 3 most recent months. */
export const archiveMonthlyPdf = (year: number, month: number, dataUrl: string) => {
  const data = readData();
  const rest = (data.pdfArchive || []).filter((e) => !(e.year === year && e.month === month));
  const entry: PdfArchiveEntry = { year, month, generatedAt: new Date().toISOString(), dataUrl };
  const next = [...rest, entry].sort((a, b) => b.year - a.year || b.month - a.month).slice(0, 3);
  data.pdfArchive = next;
  writeData(data);
  void pushPdfArchiveEntry(entry);
};

/** Looks up one month's archived payslip — the local 3-month cache first (instant), falling back
 * to Supabase (which never trims old rows) for anything older, so browsing back with the month
 * arrows can reach payslips from years ago even though only the last 3 are ever cached locally. */
export const getArchivedPdfForMonth = async (year: number, month: number): Promise<PdfArchiveEntry | null> => {
  const local = getPdfArchive().find((e) => e.year === year && e.month === month);
  if (local) return local;
  return fetchPdfArchiveEntry(year, month);
};

// ---- Actual-vs-estimated net pay reconciliation (local only, not yet synced to Supabase) ----

export const getPayrollActual = (year: number, month: number): PayrollActual | undefined => {
  const data = readData();
  return (data.payrollActuals || []).find((e) => e.year === year && e.month === month);
};

export const savePayrollActual = (entry: Omit<PayrollActual, "updatedAt">) => {
  const data = readData();
  const rest = (data.payrollActuals || []).filter((e) => !(e.year === entry.year && e.month === entry.month));
  const full: PayrollActual = { ...entry, updatedAt: new Date().toISOString() };
  data.payrollActuals = [...rest, full];
  writeData(data);
  void pushPayrollActual(full);
};

/** Clears a month's actual-net reconciliation entirely — reverts every figure for that month back
 * to the plain computed estimate, for undoing a mistaken entry. */
export const deletePayrollActual = (year: number, month: number) => {
  const data = readData();
  data.payrollActuals = (data.payrollActuals || []).filter((e) => !(e.year === year && e.month === month));
  writeData(data);
  void pushDeletePayrollActual(year, month);
};

export const exportLocalBackup = (): LocalBackupFile => {
  const data = readData();
  return {
    version: 1,
    exported_at: new Date().toISOString(),
    user_settings: data.settings,
    work_hours: data.workHours.sort((a, b) => a.date.localeCompare(b.date)),
  };
};

export const importLocalBackup = (backup: LocalBackupFile) => {
  const data = readData();
  writeData({
    ...data,
    settings: backup.user_settings,
    workHours: backup.work_hours,
  });
};

export const replaceCurrentUserData = (payload: {
  settings: UserSettings;
  workHours: WorkHour[];
  firstName?: string;
}) => {
  const data = readData();
  writeData({
    ...data,
    settings: payload.settings,
    workHours: payload.workHours,
    profile: {
      firstName: payload.firstName?.trim() || data.profile.firstName || "WorkTrack",
    },
  });
};

/**
 * Called once right after a real login/session-restore is confirmed. Two cases:
 *  - This Supabase account already has a settings row (synced before, from this device or
 *    another) → its data replaces whatever's cached locally ("server wins" — fine for one person
 *    using the app from one device at a time, not safe for genuinely concurrent multi-device
 *    editing).
 *  - Brand-new Supabase account with nothing synced yet → the opposite direction: this device's
 *    existing local data (if any) is pushed UP to Supabase instead, so a first-time sync can never
 *    silently wipe out real local history just because the cloud side started out empty.
 */
export const syncAfterLogin = async (pulled: PulledData): Promise<void> => {
  const data = readData();
  if (pulled.settings) {
    writeData({
      settings: pulled.settings,
      workHours: pulled.workHours,
      foodEntries: pulled.foodEntries,
      pdfArchive: pulled.pdfArchive,
      payrollActuals: pulled.payrollActuals,
      profile: { firstName: pulled.firstName || data.profile.firstName || "WorkTrack" },
    });
    return;
  }
  await pushSettings(data.settings, data.profile.firstName);
  await Promise.all(data.workHours.map((w) => pushWorkHour(w)));
  await Promise.all(data.foodEntries.map((e) => pushFoodEntry(e)));
  await Promise.all(data.pdfArchive.map((e) => pushPdfArchiveEntry(e)));
  await Promise.all((data.payrollActuals || []).map((e) => pushPayrollActual(e)));
};
