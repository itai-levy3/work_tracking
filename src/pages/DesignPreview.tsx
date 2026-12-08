import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { format } from "date-fns";
import {
  calcHoursBetween,
  computeCumulativeAccrued,
  computeCumulativeLeaveUsage,
  computeEffectiveHourlyRateForMonth,
  computeMonthlyPayroll,
  computeVacationMinimumStatus,
  DayPart,
  DayStatus,
  effectiveDayFraction,
  formatHM,
  fractionMultiplier,
  getCountedHours,
  getDisplayHours,
  getEffectiveDailyTarget,
  getMilestoneMessageForToday,
  getProfileFirstName,
  getSettings,
  getWorkHoursForMonth,
  upsertWorkHour,
  UserSettings,
  WorkHour,
  autoCloseOverrunShifts,
  AUTO_CLOSE_OVERTIME_HOURS,
} from "@/lib/localData";
import { CholHamoedModal } from "./design-preview/CholHamoedModal";
import { buildDayMessage, isFinishedDay } from "@/lib/dayMessages";
import { isFullyAuthenticated, isLocalAuthenticated } from "@/lib/localAuth";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LHBottomNav, LHLoadingScreen } from "./design-preview/Shared";
import { DayDetailModal } from "./design-preview/DayDetailModal";
import { ClockInEditModal } from "./design-preview/ClockInEditModal";
import { QuickDayMarkModal } from "./design-preview/QuickDayMarkModal";
import { STATUS_META } from "./design-preview/tokens";

/** Every KPI ring expands to exactly this outer diameter (bezel included) when hovered/tapped. */
const KPI_ACTIVE_DIAMETER = 168;

const WEEKDAY_HE_LONG = ["יום ראשון", "יום שני", "יום שלישי", "יום רביעי", "יום חמישי", "יום שישי", "שבת"];
const MONTH_HE = ["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"];
const dateKey = (d: Date) => format(d, "yyyy-MM-dd");
const nowHM = () => format(new Date(), "HH:mm");
export default function DesignPreview() {
  const navigate = useNavigate();
  const [activeKpi, setActiveKpi] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [firstName, setFirstName] = useState("WorkTrack");
  const [currentMonth, setCurrentMonth] = useState(() => new Date());
  const [workHours, setWorkHours] = useState<WorkHour[]>([]);
  const [tick, setTick] = useState(0); // advances every second while clocked in, to redraw the live countdown
  const [actionPopup, setActionPopup] = useState<{ kind: "in" | "out"; text: string; sub: string } | null>(null);
  const [attendanceExpanded, setAttendanceExpanded] = useState(false);
  const [offDayPrompt, setOffDayPrompt] = useState(false);
  const [offDayHoursInput, setOffDayHoursInput] = useState("8");
  const [partTimeHoursPrompt, setPartTimeHoursPrompt] = useState(false);
  const [partTimeHoursInput, setPartTimeHoursInput] = useState("");
  const [partTimeEveningPending, setPartTimeEveningPending] = useState(false);
  const [eveningConfirmOpen, setEveningConfirmOpen] = useState(false);
  const [overtimeInfoOpen, setOvertimeInfoOpen] = useState(false);

  const [dayModalDate, setDayModalDate] = useState<Date | null>(null);
  const [dayModalEntry, setDayModalEntry] = useState<WorkHour | undefined>(undefined);
  const [clockInEditOpen, setClockInEditOpen] = useState(false);
  const [quickMarkKind, setQuickMarkKind] = useState<"vacation" | "sick" | "holiday" | "off" | null>(null);
  const [cholHamoedOpen, setCholHamoedOpen] = useState(false);

  const notifyAutoClosed = (dates: string[]) => {
    if (dates.length === 0) return;
    const label = dates.map((d) => d.split("-").reverse().slice(0, 2).join("/")).join(", ");
    toast.info(`השעון נסגר אוטומטית (${label}) ודווחו שעות היעד של היום. אפשר לערוך את השעות ביומן.`, { duration: 8000 });
  };

  const loadMonth = (month: Date, s?: UserSettings) => {
    const hrs = getWorkHoursForMonth(month.getFullYear(), month.getMonth());
    setWorkHours(hrs || []);
  };

  useEffect(() => {
    if (!isLocalAuthenticated()) {
      navigate("/design-preview/login");
      return;
    }
    // A session existing isn't enough — the mandatory PIN/security-questions step may still be
    // unfinished (e.g. abandoned mid-signup). Content only renders once this resolves true, so an
    // unauthorized visitor never sees even a flash of real data before being redirected away.
    isFullyAuthenticated().then((ok) => {
      if (!ok) {
        navigate("/design-preview/login");
        return;
      }
      const s = getSettings();
      setSettings(s);
      setFirstName(getProfileFirstName());
      notifyAutoClosed(autoCloseOverrunShifts(s));
      loadMonth(currentMonth, s);
      setLoading(false);

      // Work-anniversary milestone toast — shown at most once per calendar day even if Home
      // mounts more than once (e.g. navigating back and forth), via a plain localStorage flag.
      const milestoneMsg = getMilestoneMessageForToday(s);
      if (milestoneMsg) {
        const todayFlagKey = "worktrack_milestone_shown_on";
        const shownOn = localStorage.getItem(todayFlagKey);
        const todayIso = dateKey(new Date());
        if (shownOn !== todayIso) {
          localStorage.setItem(todayFlagKey, todayIso);
          toast.success(milestoneMsg, { duration: 6000 });
        }
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!settings) return;
    loadMonth(currentMonth, settings);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentMonth]);

  const todayStr = dateKey(new Date());
  const todayEntry = useMemo(() => workHours.find((w) => w.date === todayStr), [workHours, todayStr]);
  const isClockedIn = !!todayEntry?.start_time && !todayEntry?.end_time && (todayEntry.status === "worked" || !todayEntry.status);

  useEffect(() => {
    if (!isClockedIn) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [isClockedIn]);

  // While a shift is open, check every 30s whether it ran more than 4 hours past the day's target
  // and should be closed automatically (see autoCloseOverrunShifts).
  useEffect(() => {
    if (!isClockedIn || !settings) return;
    const id = setInterval(() => {
      const closed = autoCloseOverrunShifts(settings);
      if (closed.length > 0) {
        notifyAutoClosed(closed);
        loadMonth(currentMonth, settings);
      }
    }, 30000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isClockedIn, settings, currentMonth]);

  const refresh = () => {
    if (!settings) return;
    loadMonth(currentMonth, settings);
  };

  const isPartTime = settings?.employment_type === "part_time";

  // ---- Derived stats ----
  const monthlyGoal = useMemo(() => {
    if (!settings) return 0;
    if (settings.employment_type === "part_time") return settings.part_time_monthly_target_hours || 0;
    const year = currentMonth.getFullYear();
    const month = currentMonth.getMonth();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    let total = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const date = new Date(year, month, d);
      const weekday = date.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
      if (settings.work_days[weekday]) total += settings.hours_per_day[weekday] || 0;
    }
    return total;
  }, [settings, currentMonth]);

  const totalWorked = useMemo(
    () =>
      workHours.reduce((sum, w) => {
        const isWorked = w.status === "worked" || !w.status;
        const isPaidOff = (w.status === "sick" || w.status === "vacation" || w.status === "holiday" || w.status === "off") && w.paid !== false;
        return isWorked || isPaidOff ? sum + getCountedHours(w) : sum;
      }, 0),
    [workHours],
  );
  const percentage = monthlyGoal > 0 ? Math.min(100, (totalWorked / monthlyGoal) * 100) : 0;


  // ---- This-month work days: worked days + paid vacation/sick/holiday days count, unpaid
  // leave/off days don't. Mirrors yearWorkDaysCount but scoped to the currently-viewed month. ----
  const monthWorkDaysCount = useMemo(
    () =>
      workHours.filter((w) => {
        const isWorked = (w.status === "worked" || !w.status) && getCountedHours(w) > 0;
        const isPaidLeaveDay = (w.status === "vacation" || w.status === "sick" || w.status === "holiday") && w.paid !== false;
        return isWorked || isPaidLeaveDay;
      }).length,
    [workHours],
  );
  const monthScheduledWorkDaysSoFar = useMemo(() => {
    if (!settings) return 0;
    const y = currentMonth.getFullYear();
    const m = currentMonth.getMonth();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const realToday = new Date();
    const isCurrentRealMonth = realToday.getFullYear() === y && realToday.getMonth() === m;
    const lastDay = isCurrentRealMonth ? realToday.getDate() : new Date(y, m, 1) < realToday ? daysInMonth : 0;
    let count = 0;
    for (let d = 1; d <= lastDay; d++) {
      const weekday = new Date(y, m, d).toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
      if (settings.work_days[weekday]) count += 1;
    }
    return count;
  }, [settings, currentMonth]);

  // ---- Monthly pace: hours deficit/overtime tracked per WORKED day only, summed (never netted
  // against each other). Vacation/sick/off days already move salary through payroll — they are
  // not "missing hours" and must not touch this tracker at all. A day that's still open (clocked
  // in, not yet clocked out) hasn't been judged short yet either — it waits for clock-out (or an
  // explicit day-off entry) before counting against the deficit, so mid-shift never inflates it.
  // A חג (holiday) day counts exactly like a regular worked day that hit its target dead-on — it's
  // always paid in full for its own fraction, so it's neither a deficit nor an overtime source. ----
  const dailyPace = useMemo(() => {
    if (!settings) return { workedSum: 0, targetSum: 0, deficitHours: 0, overtimeHours: 0 };
    const y = currentMonth.getFullYear();
    const m = currentMonth.getMonth();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const realToday = new Date();
    const isCurrentRealMonth = realToday.getFullYear() === y && realToday.getMonth() === m;
    const lastDay = isCurrentRealMonth ? realToday.getDate() : new Date(y, m, 1) < realToday ? daysInMonth : 0;
    let workedSum = 0;
    let targetSum = 0;
    let deficitHours = 0;
    let overtimeHours = 0;
    for (let d = 1; d <= lastDay; d++) {
      const ds = dateKey(new Date(y, m, d));
      // Days before employment even started were never "missing hours" — they simply weren't
      // work days yet, so they must never inflate the month's deficit target.
      if (settings.employment_start_date && ds < settings.employment_start_date) continue;
      const entryForDay = workHours.find((w) => w.date === ds);
      // A "יום מגוון" (mixed) day is always fully accounted for already — every hour is explicitly
      // assigned to a category by the user — so it credits the pace tracker net-zero (its own
      // target = its own worked/credited sum) rather than risking a false deficit/overtime badge
      // from trying to compare it against a single plain status.
      if (entryForDay?.dayParts?.length) {
        const isTodayMixed = isCurrentRealMonth && d === realToday.getDate();
        if (isTodayMixed && isClockedIn) continue;
        const t = getEffectiveDailyTarget(ds, entryForDay, settings);
        targetSum += t;
        workedSum += t;
        continue;
      }
      const status = entryForDay?.status;
      if (status && status !== "worked" && status !== "holiday") continue;
      const isToday = isCurrentRealMonth && d === realToday.getDate();
      if (isToday && isClockedIn) continue;
      // Today is not missing anything until it is over: no record yet, or a shift still open, is not a deficit.
      if (isToday && (!entryForDay || !isFinishedDay(entryForDay, todayStr))) continue;
      const target = getEffectiveDailyTarget(ds, entryForDay, settings);
      if (status === "holiday") {
        const credited = target * fractionMultiplier(entryForDay?.fraction);
        targetSum += credited;
        workedSum += credited;
        continue;
      }
      const worked = entryForDay ? getCountedHours(entryForDay) : 0;
      targetSum += target;
      workedSum += worked;
      const diff = worked - target;
      if (diff > 0) overtimeHours += diff;
      else if (diff < 0) deficitHours += -diff;
    }
    return { workedSum, targetSum, deficitHours, overtimeHours };
  }, [settings, currentMonth, workHours, isClockedIn]);
  // Raw per-day sums — kept separate and untouched by the net below, since actual overtime PAY
  // (computeMonthlyPayroll, elsewhere) is always based on this real accrued total regardless of
  // how the pace circle nets out. E.g. 6 days +3min each (=+18min) then one day -5min still pays
  // the full 18 minutes of overtime — it just nets to +13 in the pace circle below.
  const monthOvertime = dailyPace.overtimeHours;
  const monthRemaining = dailyPace.deficitHours;
  // The pace circle itself shows the NET of the two — how many minutes you're ahead or behind
  // overall, in one number — not the raw deficit alone. Green/ahead when overtime outweighs
  // shortfall, red/behind when shortfall outweighs overtime.
  const netPaceHours = monthOvertime - monthRemaining;
  const monthPacePercent = dailyPace.targetSum > 0 ? Math.min(100, (dailyPace.workedSum / dailyPace.targetSum) * 100) : dailyPace.workedSum > 0 ? 100 : 0;

  // Visible proof that deferred-overtime hours are actually being tracked while they accrue,
  // for anyone with settings.overtime_payout_month === "next" — the payroll-accurate figure
  // (per-day, tier-aware), not the simpler pace estimate above.
  const accruedOvertimeThisMonth = useMemo(() => {
    if (!settings || settings.overtime_payout_month !== "next") return 0;
    return computeMonthlyPayroll(currentMonth.getFullYear(), currentMonth.getMonth(), settings, workHours).ownOvertimeHours;
  }, [settings, currentMonth, workHours]);
  const accruedOvertimePayThisMonth = useMemo(() => {
    if (!settings || settings.overtime_payout_month !== "next") return 0;
    return computeMonthlyPayroll(currentMonth.getFullYear(), currentMonth.getMonth(), settings, workHours).ownOvertimePay;
  }, [settings, currentMonth, workHours]);
  const nextPayoutMonthLabel = useMemo(() => {
    const d = new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1, 1);
    return d.toLocaleDateString("he-IL", { month: "long" });
  }, [currentMonth]);

  const todayTarget = settings ? getEffectiveDailyTarget(todayStr, todayEntry, settings) : 0;
  // On a day that isn't a scheduled work day, todayTarget is 0 (so every hour worked is overtime —
  // see getDailyTargetHoursForDate). If the user confirmed a one-time shift, oneTimePlannedHours
  // carries the duration they stated purely for the countdown / estimated-exit display below.
  const displayTarget = todayEntry?.oneTimePlannedHours || todayEntry?.overtimeTargetHours || todayTarget;
  // Part-time with no planned hours today: no target at all, so the giant clock counts up like a
  // plain stopwatch instead of counting down/into "overtime" against a target that doesn't exist.
  const isOpenStopwatch = isPartTime && !todayEntry?.oneTimePlannedHours;

  // live countdown while clocked in
  const countdown = useMemo(() => {
    if (!isClockedIn || !todayEntry?.start_time) return null;
    const [sh, sm] = todayEntry.start_time.split(":").map(Number);
    const start = new Date();
    start.setHours(sh, sm, 0, 0);
    const targetMs = displayTarget * 3600 * 1000;
    const elapsedMs = Date.now() - start.getTime();
    const remainMs = targetMs - elapsedMs;
    const overtime = remainMs < 0;
    const abs = Math.abs(remainMs);
    const h = String(Math.floor(abs / 3600000)).padStart(2, "0");
    const m = String(Math.floor((abs % 3600000) / 60000)).padStart(2, "0");
    const s = String(Math.floor((abs % 60000) / 1000)).padStart(2, "0");
    return { text: `${h}:${m}:${s}`, overtime };
    // `tick` is intentionally unused in the body — it's a pure re-render trigger so this
    // recomputes every second against the live clock (Date.now()).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isClockedIn, todayEntry?.start_time, displayTarget, tick]);

  const estimatedExit = useMemo(() => {
    if (!todayEntry?.start_time) return null;
    const [sh, sm] = todayEntry.start_time.split(":").map(Number);
    const exit = new Date();
    exit.setHours(sh, sm, 0, 0);
    exit.setMinutes(exit.getMinutes() + displayTarget * 60);
    return `${String(exit.getHours()).padStart(2, "0")}:${String(exit.getMinutes()).padStart(2, "0")}`;
  }, [todayEntry?.start_time, displayTarget]);

  // ---- Leave/sick running balance (cumulative — does not reset every Jan 1) ----
  const rubricYear = new Date().getFullYear();
  const rubric = useMemo(() => {
    if (!settings) return null;
    const vAccrued = computeCumulativeAccrued(settings.annual_vacation_days || 0, settings.vacation_accrual_method, settings.employment_start_date);
    const vUsed = computeCumulativeLeaveUsage("vacation", settings);
    const sAccrued = computeCumulativeAccrued(settings.annual_sick_days || 0, settings.sick_accrual_method, settings.employment_start_date);
    const sUsed = computeCumulativeLeaveUsage("sick", settings);
    const vMonthlyRate = (settings.annual_vacation_days || 0) / 12;
    const sMonthlyRate = (settings.annual_sick_days || 0) / 12;
    const minStatus = computeVacationMinimumStatus(settings);
    return {
      vAccrued,
      vUsed,
      sAccrued,
      sUsed,
      vMonthlyRate,
      sMonthlyRate,
      minStatus,
      vAnnual: settings.annual_vacation_days || 0,
      sAnnual: settings.annual_sick_days || 0,
    };
    // `workHours` isn't read directly (compute* reads storage itself) — it's here purely so the
    // rubric recomputes after any day is saved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, workHours, rubricYear]);

  // ---- Clock in/out ----
  // Clocking in again on a day that was already clocked out earlier starts a NEW segment instead
  // of overwriting the day — the earlier shift's hours are preserved and added to, not lost.
  const doClockIn = (oneTimePlannedHours?: number, evening?: boolean, overtimeTargetHours?: number) => {
    const time = nowHM();
    const alreadyCompletedToday = todayEntry?.status === "worked" && todayEntry.start_time && todayEntry.end_time;
    if (alreadyCompletedToday && todayEntry) {
      const priorSegments: WorkHour["segments"] =
        todayEntry.segments && todayEntry.segments.length > 0
          ? todayEntry.segments
          : [{ start: todayEntry.start_time as string, end: todayEntry.end_time, evening: todayEntry.evening }];
      const priorTotal = priorSegments!.reduce((s, seg) => s + calcHoursBetween(seg.start, seg.end), 0);
      upsertWorkHour({
        ...todayEntry,
        start_time: time,
        end_time: null,
        hours_worked: priorTotal,
        segments: [...priorSegments!, { start: time, end: null, evening }],
        evening: evening ?? todayEntry.evening,
      });
    } else {
      upsertWorkHour({
        date: todayStr,
        start_time: time,
        end_time: null,
        hours_worked: 0,
        status: "worked",
        oneTimePlannedHours,
        overtimeTargetHours,
        evening,
        segments: [{ start: time, end: null, evening }],
      });
    }
    refresh();
    setActionPopup({
      kind: "in",
      text: alreadyCompletedToday ? "חזרת לעבודה! 💪" : "המשמרת התחילה! 💪",
      sub: oneTimePlannedHours
        ? `יום חד-פעמי · ${formatHM(oneTimePlannedHours)} שעות · הכל שעות נוספות`
        : overtimeTargetHours
          ? `חול המועד · ${formatHM(overtimeTargetHours)} שעות עבודה, אחר כך שעות נוספות`
          : evening
            ? `נרשמה כניסה למשמרת ערב בשעה ${time}`
            : `נרשמה כניסה בשעה ${time}`,
    });
    setTimeout(() => setActionPopup(null), 2200);
  };
  const handleClockIn = (evening?: boolean) => {
    if (!settings) return;
    // Part-time has no fixed daily schedule at all — every clock-in asks how many hours are
    // planned today (drives a countdown, same as a one-time shift), or leaves it open to count up
    // instead, until the user stops it.
    if (settings.employment_type === "part_time") {
      setPartTimeHoursInput("");
      setPartTimeEveningPending(!!evening);
      setPartTimeHoursPrompt(true);
      return;
    }
    const weekday = new Date().toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
    const isScheduledWorkDay = !!settings.work_days[weekday];
    if (!isScheduledWorkDay) {
      setOffDayHoursInput(String(settings.hours_per_day[weekday] || 8));
      setOffDayPrompt(true);
      return;
    }
    doClockIn(undefined, evening);
  };

  const confirmPartTimeClockIn = (definedHours: boolean) => {
    const hours = definedHours ? parseFloat(partTimeHoursInput.replace(/[^0-9.]/g, "")) || 0 : 0;
    setPartTimeHoursPrompt(false);
    doClockIn(definedHours && hours > 0 ? hours : undefined, partTimeEveningPending);
  };
  /** Human summary of the configured overtime rates, e.g. "שעה 1: 125% · שעה 2: 150%". */
  const overtimeTiersSummary = (() => {
    const tiers = settings?.overtime_tiers;
    if (!tiers || tiers.length === 0) return "לפי התעריף הרגיל";
    return tiers.map((t, i) => `שעה ${i + 1}: ${t.rateType === "percent" ? `${t.rateValue}%` : `${t.rateValue}₪`}`).join(" · ");
  })();

  const confirmOffDayClockIn = () => {
    const hours = parseFloat(offDayHoursInput.replace(/[^0-9.]/g, "")) || 0;
    setOffDayPrompt(false);
    if (hours <= 0) return;
    doClockIn(hours);
  };
  const handleClockOut = () => {
    if (!todayEntry?.start_time) {
      toast.error("לא נרשמה כניסה היום");
      return;
    }
    const time = nowHM();
    const segments: WorkHour["segments"] =
      todayEntry.segments && todayEntry.segments.length > 0
        ? todayEntry.segments.map((seg, i, arr) => (i === arr.length - 1 ? { ...seg, end: time } : seg))
        : [{ start: todayEntry.start_time, end: time, evening: todayEntry.evening }];
    const totalHours = segments!.reduce((s, seg) => s + calcHoursBetween(seg.start, seg.end), 0);
    // A "חול המועד" workday clocks out straight into its automatic חג remainder — the reduced
    // work target it clocked in against (overtimeTargetHours) is what's left of the normal daily
    // target, always fully paid regardless of how much overtime was worked past it.
    if (todayEntry.overtimeTargetHours !== undefined && !todayEntry.dayParts) {
      const fullTarget = getEffectiveDailyTarget(todayStr, todayEntry, settings!);
      const holidayHours = Math.max(0, fullTarget - todayEntry.overtimeTargetHours);
      const parts: DayPart[] = [
        { id: "chm-worked", category: "worked", hours: totalHours, start: segments![0].start, end: time },
        { id: "chm-holiday", category: "holiday", hours: holidayHours },
      ];
      upsertWorkHour({
        ...todayEntry,
        end_time: null,
        start_time: null,
        segments: undefined,
        status: undefined,
        hours_worked: totalHours + holidayHours,
        dayParts: parts,
      });
      refresh();
      setActionPopup({
        kind: "out",
        text: "כל הכבוד, סיימת! 🎉",
        sub: `${formatHM(totalHours)} שעות עבודה + ${formatHM(holidayHours)} שעות חג היום`,
      });
      setTimeout(() => setActionPopup(null), 2200);
      return;
    }
    upsertWorkHour({ ...todayEntry, end_time: time, hours_worked: totalHours, segments });
    refresh();
    setActionPopup({
      kind: "out",
      text: "כל הכבוד, סיימת! 🎉",
      sub: segments!.length > 1 ? `${formatHM(totalHours)} שעות היום (${segments!.length} משמרות)` : `${formatHM(totalHours)} שעות היום`,
    });
    setTimeout(() => setActionPopup(null), 2200);
  };

  const toggleAllowLongOvertime = () => {
    if (!todayEntry) return;
    const next = !todayEntry.allowLongOvertime;
    upsertWorkHour({ ...todayEntry, allowLongOvertime: next || undefined });
    refresh();
    toast.success(
      next
        ? "השעון לא ייסגר אוטומטית היום. זכור לסגור אותו ביציאה."
        : `השעון ייסגר אוטומטית אחרי ${AUTO_CLOSE_OVERTIME_HOURS} שעות נוספות.`
    );
  };

  const openDayModal = (date: Date, entry: WorkHour | undefined) => {
    setDayModalDate(date);
    setDayModalEntry(entry);
  };

  if (loading || !settings) {
    return <LHLoadingScreen />;
  }

  /** "3/4", "חצי", "1/4" for a non-full leave day — null for a full day (nothing worth calling out). */
  const fractionLabelFor = (entry: WorkHour, target: number): string | null => {
    if (entry.leaveHours !== undefined && target > 0) {
      const ratio = entry.leaveHours / target;
      if (Math.abs(ratio - 1) < 0.02) return null;
      if (Math.abs(ratio - 0.75) < 0.02) return "3/4";
      if (Math.abs(ratio - 0.5) < 0.02) return "חצי";
      if (Math.abs(ratio - 0.25) < 0.02) return "1/4";
      return `${Math.round(ratio * 100)}%`;
    }
    const f = entry.fraction;
    if (!f || f === "full") return null;
    return f === "three_quarters" ? "3/4" : f === "half" ? "חצי" : "1/4";
  };
  /** Exact ₪ amount lost for a given unpaid hour count on a given day — the same effective hourly
   * rate computeRawMonthPay itself uses for that month (cap-mode aware). */
  const unpaidAmountFor = (dateStr: string, hours: number): number => {
    if (hours <= 0) return 0;
    const d = new Date(`${dateStr}T00:00:00`);
    return hours * computeEffectiveHourlyRateForMonth(d.getFullYear(), d.getMonth(), settings);
  };
  const moneyHe = (n: number) => `₪${Math.round(n).toLocaleString("he-IL")}`;

  // The most recent finished day, in plain words (same messages as the daily feed in Reports).
  const latestFinished = [...workHours].filter((w) => isFinishedDay(w, todayStr)).sort((a, b) => b.date.localeCompare(a.date))[0];
  const latestMsg = latestFinished ? buildDayMessage(latestFinished, settings) : null;

  // Sorted newest-first. `workHours` is already scoped to the viewed month, so switching months
  // naturally shows only that month's records.
  const allMonthDays = [...workHours].sort((a, b) => b.date.localeCompare(a.date));
  const recentDays = attendanceExpanded ? allMonthDays : allMonthDays.slice(0, 5);
  const hour = new Date().getHours();
  const greeting = hour < 5 ? "לילה טוב" : hour < 12 ? "בוקר טוב" : hour < 18 ? "צהריים טובים" : "ערב טוב";

  return (
    <div
      dir="rtl"
      className="min-h-screen w-full flex flex-col"
      style={{ background: "#F8FAFF", color: "#1b1b1f", fontFamily: "'Heebo', system-ui, sans-serif" }}
    >
      <style>{`
        .material-symbols-outlined {
          font-family: 'Material Symbols Outlined';
          font-weight: normal;
          font-style: normal;
          font-size: 24px;
          line-height: 1;
          letter-spacing: normal;
          text-transform: none;
          display: inline-block;
          white-space: nowrap;
          word-wrap: normal;
          direction: ltr;
          -webkit-font-feature-settings: 'liga';
          -webkit-font-smoothing: antialiased;
        }
        .tabular-nums { font-variant-numeric: tabular-nums; }
        .lh-rise { animation: lh-rise .7s cubic-bezier(.16,1,.3,1) both; }
        .kpi-rise { animation: kpi-rise .6s cubic-bezier(.16,1,.3,1) both; }
        @keyframes kpi-rise { from { opacity: 0; transform: translateY(10px) scale(0.9); } to { opacity: 1; transform: translateY(0) scale(1); } }
        @keyframes kpi-spin { to { transform: rotate(360deg); } }
        .kpi-orbit { animation: kpi-orbit-spin 22s linear infinite; }
        @keyframes kpi-orbit-spin { to { transform: rotate(360deg); } }
        .kpi-sparkle { animation: kpi-twinkle 2.6s ease-in-out infinite; }
        @keyframes kpi-twinkle { 0%,100% { opacity: 0; transform: scale(0.4) translateY(0); } 50% { opacity: 1; transform: scale(1.2) translateY(-4px); } }
        .rubric-glow { animation: rubric-glow-pulse 3.4s ease-in-out infinite; }
        @keyframes rubric-glow-pulse { 0%,100% { opacity: 0.35; transform: scale(0.96); } 50% { opacity: 0.65; transform: scale(1.06); } }
        .rubric-ring:hover { transform: translateY(-3px) scale(1.03); }
        .rubric-ring { transition: transform .3s cubic-bezier(.34,1.56,.64,1); }
        @media (hover: hover) and (pointer: fine) {
          .kpi-pop:hover { transform: scale(var(--kpi-pop-scale)) !important; }
          .kpi-rise:hover { z-index: 60 !important; }
          .attend-btn:hover { transform: scale(1.035); filter: brightness(1.06); box-shadow: 0 22px 40px -10px var(--attend-glow) !important; }
        }
        .attend-btn { transition: transform .25s cubic-bezier(.34,1.56,.64,1), filter .25s, box-shadow .25s; }
        .attend-btn:active { transform: scale(0.97); }
        @keyframes lh-rise { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes action-pop { 0% { opacity: 0; transform: translateY(10px) scale(0.9); } 15% { opacity: 1; transform: translateY(0) scale(1.03); } 25% { transform: scale(1); } 85% { opacity: 1; } 100% { opacity: 0; transform: translateY(-6px) scale(0.98); } }
        .action-popup { animation: action-pop 2.2s cubic-bezier(.16,1,.3,1) both; }
      `}</style>

      {/* Header */}
      <header className="fixed top-0 inset-x-0 z-50 bg-[#F8FAFF]/70 backdrop-blur-2xl" style={{ paddingTop: "env(safe-area-inset-top,0px)" }}>
        <div className="h-20 px-6 flex items-center justify-between max-w-[440px] mx-auto">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-[#000114] flex items-center justify-center shadow-lg" style={{ boxShadow: "0 10px 20px -6px rgba(0,1,20,0.3)" }}>
              <span className="material-symbols-outlined text-white text-[20px]">person</span>
            </div>
            <span className="text-[17px] leading-6 font-bold text-[#1b1b1f]">שלום, {firstName}</span>
          </div>
          <button className="w-11 h-11 flex items-center justify-center rounded-full hover:bg-[#f0edf1] transition-colors duration-300">
            <span className="material-symbols-outlined text-[#46464f] text-[24px]">notifications</span>
          </button>
        </div>
      </header>

      <main className="flex-1 relative w-full pt-20 pb-32 px-6 overflow-hidden">
        {/* Atmospheric background glows */}
        <div className="fixed inset-0 pointer-events-none overflow-hidden" style={{ zIndex: -1 }}>
          <div className="absolute -top-[10%] -right-[10%] w-[50%] h-[50%] rounded-full" style={{ background: "#7639FF", opacity: 0.05, filter: "blur(120px)" }} />
          <div className="absolute top-[20%] -left-[20%] w-[60%] h-[60%] rounded-full" style={{ background: "#00D2FF", opacity: 0.05, filter: "blur(120px)" }} />
          <div className="absolute bottom-[10%] right-[10%] w-[40%] h-[40%] rounded-full" style={{ background: "#19CEA0", opacity: 0.05, filter: "blur(120px)" }} />
          <div className="absolute -bottom-[20%] -left-[10%] w-[50%] h-[50%] rounded-full" style={{ background: "#723AFF", opacity: 0.05, filter: "blur(120px)" }} />
        </div>

        <div className="flex flex-col w-full gap-10 max-w-[440px] mx-auto">
          {/* Header & event banner */}
          <div className="lh-rise flex flex-col gap-4" style={{ animationDelay: "0ms" }}>
            <div className="flex flex-col relative pt-4">
              <h1 className="text-[32px] leading-[40px] tracking-[-0.02em] font-bold text-[#1b1b1f]">{greeting}, {firstName} 👋</h1>
              <p className="text-[18px] leading-[28px] text-[#46464f]">{WEEKDAY_HE_LONG[new Date().getDay()]}, {new Date().getDate()} ב{MONTH_HE[new Date().getMonth()]} {new Date().getFullYear()}</p>
            </div>
          </div>

          {/* Shift timer hero */}
          <div className="lh-rise bg-white/70 backdrop-blur-2xl rounded-[32px] p-6 relative flex flex-col items-center overflow-hidden border border-white/60" style={{ animationDelay: "80ms", boxShadow: "0 24px 48px rgba(35,50,100,0.06)" }}>
            <div className="text-[12px] font-bold leading-4 text-[#46464f] mb-2 z-10" style={{ letterSpacing: "0.15em" }}>
              {isClockedIn ? "זמן נותר עד סיום המשמרת" : "טרם נרשמה כניסה היום"}
            </div>

            <div className="relative w-full max-w-[320px] z-10" style={{ height: 148, overflow: "hidden", perspective: 700 }}>
              <svg aria-hidden="true"
                className="absolute bottom-2 w-full"
                style={{ height: "230%", transform: "rotateX(14deg) scale(1.06)", transformOrigin: "50% 100%", filter: "drop-shadow(0 14px 22px rgba(118,57,255,0.28)) drop-shadow(0 4px 10px rgba(0,210,255,0.25))" }}
                viewBox="0 0 100 100"
              >
                <path d="M 6 52 A 44 44 0 0 1 94 52" fill="none" stroke="#EEF2F9" strokeLinecap="round" strokeWidth="3" />
                <path d="M 6 52 A 44 44 0 0 1 68 10" fill="none" stroke="url(#arcGradientHero)" strokeLinecap="round" strokeWidth="6" />
                <circle cx="68" cy="10" r="4.5" fill="#19CEA0" style={{ filter: "drop-shadow(0 0 10px rgba(25,206,160,0.9)) drop-shadow(0 0 20px rgba(25,206,160,0.5))" }} />
                <path d="M 12 52 A 38 38 0 0 1 88 52" fill="none" opacity="0.5" stroke="#E2E8F0" strokeDasharray="1 6" strokeLinecap="round" strokeWidth="1" />
                <defs>
                  <linearGradient id="arcGradientHero" x1="0%" x2="100%" y1="100%" y2="0%">
                    <stop offset="0%" stopColor="#7639FF" />
                    <stop offset="33%" stopColor="#00D2FF" />
                    <stop offset="66%" stopColor="#00E5FF" />
                    <stop offset="100%" stopColor="#19CEA0" />
                  </linearGradient>
                </defs>
              </svg>
            </div>

            <div className="relative flex flex-col items-center -mt-1 mb-6 z-10">
              <div
                className="absolute rounded-full pointer-events-none"
                style={{ width: 260, height: 130, top: -20, background: "radial-gradient(ellipse at center, rgba(118,57,255,0.16), rgba(0,210,255,0.10) 55%, transparent 75%)", filter: "blur(18px)", zIndex: -1 }}
              />
              <span
                dir="ltr"
                className="tabular-nums leading-none"
                style={{
                  display: "inline-block",
                  fontSize: 62,
                  lineHeight: "64px",
                  letterSpacing: "-0.03em",
                  fontWeight: 800,
                  paddingInline: 6,
                  backgroundImage: isOpenStopwatch
                    ? "linear-gradient(160deg,#7639FF 10%,#00D2FF 100%)"
                    : countdown?.overtime
                      ? "linear-gradient(160deg,#0F766E 10%,#19CEA0 100%)"
                      : "linear-gradient(160deg,#101A46 10%,#3B4FA0 60%,#00A9D6 110%)",
                  WebkitBackgroundClip: "text",
                  backgroundClip: "text",
                  color: "transparent",
                  filter: "drop-shadow(0 4px 10px rgba(16,26,70,0.2))",
                }}
              >
                {countdown ? `${!isOpenStopwatch && countdown.overtime ? "+" : ""}${countdown.text}` : "--:--:--"}
              </span>
              <span className="text-[13px] font-bold mt-3 px-4 py-1.5 rounded-full border" style={{ color: "#7639FF", background: "rgba(118,57,255,0.07)", borderColor: "rgba(118,57,255,0.15)" }}>
                {isOpenStopwatch
                  ? "טיימר פתוח — סוגרים מתי שרוצים"
                  : isPartTime
                    ? `יעד היום: ${formatHM(displayTarget)} שעות`
                    : todayEntry?.oneTimePlannedHours
                      ? `יום חד-פעמי: ${formatHM(displayTarget)} (הכל נוספות)`
                      : `יעד יומי: ${formatHM(displayTarget)}`}
              </span>
            </div>

            <div className="flex justify-between w-full px-2 z-10 gap-4">
              <button
                type="button"
                onClick={() => isClockedIn && setClockInEditOpen(true)}
                disabled={!isClockedIn}
                className="flex-1 flex flex-col items-center bg-white/50 backdrop-blur-md rounded-2xl px-4 py-3 border border-white shadow-sm relative"
              >
                <span className="text-[12px] font-bold text-[#46464f] mb-1 flex items-center gap-1">
                  כניסה
                  {isClockedIn && <span className="material-symbols-outlined" style={{ fontSize: 13, color: "#7639FF" }}>edit</span>}
                </span>
                <span className="text-[24px] font-bold tabular-nums leading-none" style={{ color: "#101A46" }}>{todayEntry?.start_time || "--:--"}</span>
              </button>
              {!isOpenStopwatch && (
                <div className="flex-1 flex flex-col items-center bg-white/50 backdrop-blur-md rounded-2xl px-4 py-3 border border-white shadow-sm">
                  <span className="text-[12px] font-bold text-[#46464f] mb-1">{todayEntry?.end_time ? "יציאה" : "יציאה משוערת"}</span>
                  <span className="text-[24px] font-bold tabular-nums leading-none" style={{ color: "#101A46" }}>{todayEntry?.end_time || estimatedExit || "--:--"}</span>
                </div>
              )}
            </div>
          </div>

          {/* Attendance buttons */}
          <div className="lh-rise flex gap-5 relative" style={{ animationDelay: "140ms" }}>
            {actionPopup && (
              <div
                className="action-popup absolute -top-16 inset-x-0 flex justify-center z-30 pointer-events-none"
              >
                <div
                  className="px-5 py-3 rounded-2xl flex items-center gap-3 shadow-2xl"
                  style={{
                    background: actionPopup.kind === "in" ? "linear-gradient(to bottom right,#19CEA0,#00D2FF)" : "linear-gradient(to bottom right,#7639FF,#00D2FF)",
                    boxShadow: actionPopup.kind === "in" ? "0 16px 32px -8px rgba(25,206,160,0.5)" : "0 16px 32px -8px rgba(118,57,255,0.5)",
                  }}
                >
                  <span className="material-symbols-outlined text-white" style={{ fontVariationSettings: "'FILL' 1" }}>{actionPopup.kind === "in" ? "check_circle" : "celebration"}</span>
                  <div className="flex flex-col">
                    <span className="text-white font-bold text-[14px] leading-tight">{actionPopup.text}</span>
                    <span className="text-white/85 text-[11px] leading-tight">{actionPopup.sub}</span>
                  </div>
                </div>
              </div>
            )}
            <button
              onClick={handleClockOut}
              disabled={!isClockedIn}
              className="attend-btn flex-1 rounded-[24px] p-4 flex flex-col items-center justify-center gap-3 active:scale-[0.98] relative overflow-hidden border border-white/40 group disabled:opacity-40 disabled:pointer-events-none"
              style={{ background: "linear-gradient(to bottom right,#19CEA0,#00D2FF)", boxShadow: "0 16px 32px -8px rgba(25,206,160,0.4)", ["--attend-glow" as unknown as string]: "rgba(25,206,160,0.6)" }}
            >
              <div className="absolute -bottom-10 -right-10 w-32 h-32 rounded-full pointer-events-none" style={{ background: "rgba(255,255,255,0.2)", filter: "blur(24px)" }} />
              <div className="w-14 h-14 rounded-full flex items-center justify-center text-white relative z-10 border border-white/30" style={{ background: "rgba(255,255,255,0.2)", boxShadow: "inset 0 2px 4px rgba(255,255,255,0.4)" }}>
                <span className="material-symbols-outlined" style={{ fontVariationSettings: "'FILL' 1" }}>logout</span>
              </div>
              <span className="text-[18px] font-bold text-white relative z-10">יצאתי עכשיו</span>
            </button>
            <button
              onClick={() => handleClockIn()}
              disabled={isClockedIn}
              className="attend-btn flex-1 rounded-[24px] p-4 flex flex-col items-center justify-center gap-3 active:scale-[0.98] relative overflow-hidden border border-white/40 group disabled:opacity-40 disabled:pointer-events-none"
              style={{ background: "linear-gradient(to bottom right,#7639FF,#00D2FF)", boxShadow: "0 16px 32px -8px rgba(118,57,255,0.4)", ["--attend-glow" as unknown as string]: "rgba(118,57,255,0.6)" }}
            >
              <div className="absolute -bottom-10 -right-10 w-32 h-32 rounded-full pointer-events-none" style={{ background: "rgba(255,255,255,0.2)", filter: "blur(24px)" }} />
              <div className="w-14 h-14 rounded-full flex items-center justify-center text-white relative z-10 border border-white/30" style={{ background: "rgba(255,255,255,0.2)", boxShadow: "inset 0 2px 4px rgba(255,255,255,0.4)" }}>
                <span className="material-symbols-outlined" style={{ fontVariationSettings: "'FILL' 1" }}>login</span>
              </div>
              <span className="text-[18px] font-bold text-white relative z-10">נכנסתי עכשיו</span>
            </button>
          </div>
          {isClockedIn && !isOpenStopwatch && (
            <button
              type="button"
              onClick={toggleAllowLongOvertime}
              aria-pressed={!!todayEntry?.allowLongOvertime}
              className="lh-rise -mt-4 mx-auto flex items-center gap-2 pl-4 pr-2 py-1.5 rounded-full border active:scale-[0.96] transition-transform"
              style={
                todayEntry?.allowLongOvertime
                  ? { background: "#7639FF", borderColor: "#7639FF", color: "#fff" }
                  : { background: "rgba(255,255,255,0.7)", borderColor: "rgba(118,57,255,0.25)", color: "#46464f" }
              }
            >
              <span className="text-[12.5px] font-bold">
                {todayEntry?.allowLongOvertime
                  ? "יותר מ-4 שעות נוספות היום · השעון לא ייסגר לבד"
                  : "אני יודע שאעשה יותר מ-4 שעות נוספות היום"}
              </span>
              <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 18, fontVariationSettings: todayEntry?.allowLongOvertime ? "'FILL' 1" : "'FILL' 0" }}>
                {todayEntry?.allowLongOvertime ? "check_circle" : "more_time"}
              </span>
            </button>
          )}
          {!isClockedIn && settings.evening_shift_enabled && (
            <button
              onClick={() => (new Date().getHours() < 12 ? setEveningConfirmOpen(true) : handleClockIn(true))}
              className="lh-rise -mt-4 mx-auto flex items-center gap-2.5 pl-5 pr-2 py-2 rounded-full relative overflow-hidden active:scale-[0.96] transition-transform"
              style={{
                background: "linear-gradient(120deg, #1B1440 0%, #4C3AA8 55%, #7639FF 100%)",
                boxShadow: "0 12px 28px -10px rgba(76,58,168,0.6), inset 0 1px 0 rgba(255,255,255,0.14)",
              }}
            >
              <span className="absolute rounded-full pointer-events-none" style={{ width: 8, height: 8, top: 8, left: 26, background: "#fff", opacity: 0.9, boxShadow: "0 0 6px 1px rgba(255,255,255,0.7)" }} />
              <span className="absolute rounded-full pointer-events-none" style={{ width: 4, height: 4, top: 20, left: 44, background: "#fff", opacity: 0.6 }} />
              <span className="text-[13px] font-bold text-white relative z-10">התחלת משמרת ערב</span>
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 relative z-10"
                style={{ background: "rgba(255,255,255,0.16)", boxShadow: "inset 0 1px 2px rgba(255,255,255,0.3)" }}
              >
                <span className="material-symbols-outlined text-white" style={{ fontSize: 17, fontVariationSettings: "'FILL' 1" }}>bedtime</span>
              </div>
            </button>
          )}

          {/* Quick same-day marking — vacation/sick/holiday/off, without opening the day editor.
              "off" only makes sense before a shift starts — once clocked in, the day is already
              being worked, so that option disappears (vacation/sick/holiday stay available to
              sign off the rest of the day from this moment, via the modal's own flow). */}
          <div className="lh-rise flex items-center justify-center gap-4" style={{ animationDelay: "160ms" }}>
            {(["vacation", "sick", "holiday", "off"] as const)
              .filter((k) => k !== "off" || !isClockedIn)
              .map((k) => {
              const meta = STATUS_META[k];
              return (
                <button
                  key={k}
                  onClick={() => setQuickMarkKind(k)}
                  className="flex flex-col items-center gap-1.5 active:scale-95 transition-transform"
                >
                  <div
                    className="w-12 h-12 rounded-full flex items-center justify-center"
                    style={{ background: `linear-gradient(155deg, ${meta.grad[0]}, ${meta.grad[1]})`, boxShadow: `0 10px 22px -6px ${meta.glow}` }}
                  >
                    <span className="material-symbols-outlined text-white" style={{ fontSize: 20 }}>{meta.icon}</span>
                  </div>
                  <span className="text-[10.5px] font-bold" style={{ color: "#46464f" }}>{meta.label}</span>
                </button>
              );
            })}
            {!isClockedIn && (
              <button onClick={() => setCholHamoedOpen(true)} className="flex flex-col items-center gap-1.5 active:scale-95 transition-transform">
                <div className="w-12 h-12 rounded-full flex items-center justify-center" style={{ background: "linear-gradient(155deg, #7639FF, #B39CFF)", boxShadow: "0 10px 22px -6px rgba(118,57,255,0.5)" }}>
                  <span className="material-symbols-outlined text-white" style={{ fontSize: 20 }}>festival</span>
                </div>
                <span className="text-[10.5px] font-bold" style={{ color: "#46464f" }}>חול המועד</span>
              </button>
            )}
          </div>

          {/* Month selector + KPI instruments */}
          <div className="lh-rise flex flex-col gap-6" style={{ animationDelay: "200ms" }}>
            <div className="flex justify-center -mb-2 z-10 relative">
              <div className="bg-white/80 backdrop-blur-xl rounded-full px-6 py-3 flex items-center gap-6 border border-white" style={{ boxShadow: "0 8px 24px rgba(35,50,100,0.05)" }}>
                <button onClick={() => { setAttendanceExpanded(false); setCurrentMonth((m) => new Date(m.getFullYear(), m.getMonth() - 1, 1)); }} className="text-[#46464f] hover:text-[#7639FF] transition-colors">
                  <span className="material-symbols-outlined">chevron_right</span>
                </button>
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[20px]" style={{ color: "#7639FF" }}>calendar_today</span>
                  <span className="text-[18px] font-bold" style={{ color: "#101A46" }}>{MONTH_HE[currentMonth.getMonth()]} {currentMonth.getFullYear()}</span>
                </div>
                <button onClick={() => { setAttendanceExpanded(false); setCurrentMonth((m) => new Date(m.getFullYear(), m.getMonth() + 1, 1)); }} className="text-[#46464f] hover:text-[#7639FF] transition-colors">
                  <span className="material-symbols-outlined">chevron_left</span>
                </button>
              </div>
            </div>

            <div
              className="-mx-6 px-4 pt-12 pb-8 flex justify-center items-center relative"
              style={{ background: "rgba(255,255,255,0.35)", backdropFilter: "blur(20px)", borderTop: "1px solid rgba(255,255,255,0.6)", borderBottom: "1px solid rgba(255,255,255,0.6)" }}
            >
              <div className="absolute -top-20 left-1/3 w-64 h-64 rounded-full pointer-events-none" style={{ background: "radial-gradient(circle, rgba(118,57,255,0.1), transparent 70%)" }} />
              <div className="absolute -bottom-20 right-1/4 w-56 h-56 rounded-full pointer-events-none" style={{ background: "radial-gradient(circle, rgba(0,210,255,0.08), transparent 70%)" }} />

              <svg aria-hidden="true" className="absolute pointer-events-none kpi-orbit" style={{ width: 420, height: 420, top: "50%", left: "50%", marginTop: -210, marginLeft: -210, opacity: 0.35 }} viewBox="0 0 100 100">
                <circle cx="50" cy="50" r="47" fill="none" stroke="url(#orbitGrad)" strokeWidth="0.4" strokeDasharray="0.5 4" strokeLinecap="round" />
                <defs>
                  <linearGradient id="orbitGrad" x1="0%" x2="100%" y1="0%" y2="100%">
                    <stop offset="0%" stopColor="#7639FF" />
                    <stop offset="100%" stopColor="#19CEA0" />
                  </linearGradient>
                </defs>
              </svg>
              {[
                { top: "4%", left: "6%", d: "0s", s: 5 },
                { top: "62%", left: "4%", d: ".7s", s: 4 },
                { top: "8%", left: "92%", d: "1.4s", s: 4 },
                { top: "72%", left: "94%", d: "2.1s", s: 5 },
                { top: "92%", left: "48%", d: "1s", s: 3 },
              ].map((sp, si) => (
                <div key={si} className="kpi-sparkle absolute rounded-full pointer-events-none" style={{ top: sp.top, left: sp.left, width: sp.s, height: sp.s, background: "white", boxShadow: "0 0 6px 2px rgba(118,57,255,0.5)", animationDelay: sp.d, zIndex: 50 }} />
              ))}

              {[
                { icon: "speed", label: "קצב השלמה", sub: "מהיעד החודשי", value: `${Math.round(percentage)}%`, grad: ["#7639FF", "#00D2FF"], glow: "rgba(118,57,255,0.55)", trackTint: "rgba(118,57,255,0.12)", percent: percentage, size: 124, lift: 0, zIndex: 10, overlap: 0, badge: 23 },
                {
                  icon: "hourglass_bottom",
                  label: netPaceHours < 0 ? "בחוסר החודש" : "בעודף החודש",
                  sub: "לעומת הקצב הצפוי",
                  value: netPaceHours < 0 ? formatHM(-netPaceHours) : `+${formatHM(netPaceHours)}`,
                  // One net number, not the raw deficit alone — red only when the net across the
                  // whole month is actually negative (shortfall days outweigh overtime days).
                  grad: netPaceHours < 0 ? ["#DC2626", "#F87171"] : ["#0F766E", "#19CEA0"],
                  glow: netPaceHours < 0 ? "rgba(220,38,38,0.55)" : "rgba(15,118,110,0.55)",
                  trackTint: netPaceHours < 0 ? "rgba(220,38,38,0.14)" : "rgba(15,118,110,0.14)",
                  percent: monthPacePercent,
                  size: 80,
                  lift: 12,
                  zIndex: 20,
                  overlap: -19,
                  badge: 18,
                },
                { icon: "event_available", label: "ימי עבודה", sub: "החודש", value: String(monthWorkDaysCount), grad: ["#00D2FF", "#7FEFFF"], glow: "rgba(0,210,255,0.55)", trackTint: "rgba(0,210,255,0.12)", percent: monthScheduledWorkDaysSoFar > 0 ? Math.min(100, (monthWorkDaysCount / monthScheduledWorkDaysSoFar) * 100) : 0, size: 66, lift: 21, zIndex: 30, overlap: -15, badge: 16 },
                { icon: "flag", label: "יעד חודשי", sub: `${formatHM(monthlyGoal)} שעות`, value: String(Math.round(monthlyGoal)), grad: ["#7639FF", "#B39CFF"], glow: "rgba(118,57,255,0.55)", trackTint: "rgba(118,57,255,0.12)", percent: 100, size: 56, lift: 29, zIndex: 40, overlap: -14, badge: 14 },
              ].map((k, i) => {
                const r = 43;
                const c = 2 * Math.PI * r;
                const dashoffset = c * (1 - k.percent / 100);
                const isActive = activeKpi === i;
                return (
                  <div
                    key={k.label}
                    className="kpi-rise relative flex flex-col items-center gap-2"
                    style={{ animationDelay: `${i * 90}ms`, marginTop: k.lift, marginRight: k.overlap, zIndex: isActive ? 60 : k.zIndex }}
                  >
                    <div
                      className="kpi-pop flex flex-col items-center gap-2 cursor-pointer select-none"
                      style={
                        {
                          "--kpi-pop-scale": (KPI_ACTIVE_DIAMETER / (k.size + 10)).toFixed(3),
                          transform: isActive ? `scale(${(KPI_ACTIVE_DIAMETER / (k.size + 10)).toFixed(3)})` : undefined,
                          transition: "transform .35s cubic-bezier(.34,1.56,.64,1)",
                        } as React.CSSProperties
                      }
                      onClick={() => setActiveKpi((a) => (a === i ? null : i))}
                    >
                      <div
                        className="relative flex items-center justify-center rounded-full"
                        style={{
                          width: k.size + 10,
                          height: k.size + 10,
                          background: "linear-gradient(155deg, rgba(255,255,255,0.9), rgba(210,215,230,0.4))",
                          boxShadow: "0 2px 4px rgba(255,255,255,0.9) inset, 0 -2px 4px rgba(35,50,100,0.06) inset",
                        }}
                      >
                        <div
                          className="absolute z-20 flex items-center justify-center rounded-full"
                          style={{ top: -k.badge * 0.28, width: k.badge, height: k.badge, background: `linear-gradient(155deg, ${k.grad[0]}, ${k.grad[1]})`, boxShadow: `0 4px 10px -2px ${k.glow}, 0 0 0 3px #F8FAFF` }}
                        >
                          <span className="material-symbols-outlined text-white" style={{ fontSize: k.badge * 0.55 }}>{k.icon}</span>
                        </div>

                        <div
                          className="relative flex items-center justify-center rounded-full"
                          style={{ width: k.size, height: k.size, background: "linear-gradient(155deg, rgba(255,255,255,0.9), rgba(255,255,255,0.5))", boxShadow: `0 14px 28px -10px ${k.glow}, inset 0 2px 3px rgba(255,255,255,0.9), inset 0 -3px 6px rgba(35,50,100,0.08)` }}
                        >
                          <svg aria-hidden="true" className="absolute inset-0 w-full h-full" style={{ transform: "rotate(-90deg)" }} viewBox="0 0 100 100">
                            <defs>
                              <linearGradient id={`kpiGrad${i}`} x1="0%" x2="100%" y1="0%" y2="100%">
                                <stop offset="0%" stopColor={k.grad[0]} />
                                <stop offset="100%" stopColor={k.grad[1]} />
                              </linearGradient>
                            </defs>
                            <circle cx="50" cy="50" r={r} fill="none" stroke={k.trackTint} strokeWidth="6" />
                            <circle cx="50" cy="50" r={r} fill="none" stroke={`url(#kpiGrad${i})`} strokeDasharray={c} strokeDashoffset={dashoffset} strokeLinecap="round" strokeWidth="6.5" style={{ filter: `drop-shadow(0 2px 5px ${k.glow})` }} />
                          </svg>
                          <div className="absolute inset-[6px] rounded-full" style={{ background: "rgba(255,255,255,0.55)", backdropFilter: "blur(6px)", boxShadow: "inset 0 3px 6px rgba(35,50,100,0.06), inset 0 -1px 2px rgba(255,255,255,0.8)" }} />
                          <span
                            className="tabular-nums relative z-10 leading-none"
                            style={{
                              fontFamily: "'Bricolage Grotesque', 'Heebo', system-ui, sans-serif",
                              fontSize: k.size >= 118 ? 30 : k.size >= 76 ? 22 : k.size >= 62 ? 17 : 14,
                              fontWeight: 800,
                              letterSpacing: "-0.03em",
                              backgroundImage: `linear-gradient(160deg, ${k.grad[0]}, ${k.grad[1]})`,
                              WebkitBackgroundClip: "text",
                              backgroundClip: "text",
                              color: "transparent",
                              filter: `drop-shadow(0 2px 6px ${k.glow})`,
                            }}
                          >
                            {k.value}
                          </span>
                        </div>
                      </div>
                      <div className="flex flex-col items-center gap-0.5">
                        <span className="text-[11px] font-bold text-[#101A46]">{k.label}</span>
                        <span className="text-[9px] font-medium text-[#8892b0]">{k.sub}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            {settings.overtime_payout_month === "next" && (
              <div className="flex justify-center -mt-1 mb-1">
                <button
                  onClick={() => setOvertimeInfoOpen(true)}
                  aria-label="שעות נוספות שנצברו החודש"
                  className="w-9 h-9 rounded-full flex items-center justify-center transition-transform active:scale-90"
                  style={{ background: "linear-gradient(155deg,#00A8CC,#00D2FF)", boxShadow: "0 8px 18px -6px rgba(0,168,204,0.55)" }}
                >
                  <span className="material-symbols-outlined text-white text-[18px]">sync_alt</span>
                </button>
              </div>
            )}
          </div>

          {/* Monthly work hours hero */}
          <div className="lh-rise bg-white/70 backdrop-blur-2xl rounded-[32px] p-6 flex flex-col gap-6 border border-white/80 relative overflow-hidden" style={{ animationDelay: "260ms", boxShadow: "0 24px 48px rgba(35,50,100,0.05)" }}>
            <div className="absolute -right-20 -top-20 w-80 h-80 rounded-full pointer-events-none" style={{ background: "linear-gradient(to bottom right, rgba(118,57,255,0.05), rgba(0,210,255,0.05))", filter: "blur(60px)" }} />
            <div className="flex flex-col items-center text-center z-10 w-full">
              <span className="text-[16px] font-bold mb-1" style={{ color: "#101A46" }}>שעות עבודה החודש</span>
              <div className="relative w-full h-32 flex items-center justify-center my-4">
                <svg aria-hidden="true" className="absolute inset-0 w-full h-full" preserveAspectRatio="xMidYMid meet" viewBox="0 0 200 100">
                  <defs>
                    <linearGradient id="torusGrad" x1="0%" x2="100%" y1="0%" y2="100%">
                      <stop offset="0%" stopColor="#7639FF" />
                      <stop offset="50%" stopColor="#00D2FF" />
                      <stop offset="100%" stopColor="#19CEA0" />
                    </linearGradient>
                    <filter id="glow3d">
                      <feGaussianBlur stdDeviation="4" result="coloredBlur" />
                      <feMerge>
                        <feMergeNode in="coloredBlur" />
                        <feMergeNode in="SourceGraphic" />
                      </feMerge>
                    </filter>
                  </defs>
                  <ellipse cx="100" cy="50" rx="80" ry="30" fill="none" stroke="#F0F4F8" strokeWidth="4" />
                  <ellipse cx="100" cy="50" rx="80" ry="30" fill="none" stroke="url(#torusGrad)" strokeDasharray="350" strokeDashoffset={350 - (percentage / 100) * 238} strokeLinecap="round" strokeWidth="8" opacity="0.9" filter="url(#glow3d)" />
                  <ellipse cx="100" cy="48" rx="78" ry="28" fill="none" stroke="white" strokeDasharray="100 400" strokeDashoffset="20" strokeWidth="1.5" opacity="0.6" />
                </svg>
                <div className="relative flex flex-col items-center justify-center" style={{ zIndex: 20 }}>
                  <span
                    className="tabular-nums tracking-tighter leading-none"
                    style={{ fontSize: 56, fontWeight: 800, backgroundImage: "linear-gradient(to bottom,#101A46,#273777)", WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent", filter: "drop-shadow(0 2px 8px rgba(16,26,70,0.1))" }}
                  >
                    {formatHM(totalWorked)}
                  </span>
                </div>
              </div>
              <span className="text-[13px] font-medium text-[#46464f] px-4 py-1 rounded-full border border-white" style={{ background: "rgba(246,242,247,0.5)" }}>
                מתוך {formatHM(monthlyGoal)} שעות
              </span>
            </div>

            <div className="relative flex flex-col items-center gap-1 z-10 w-full pt-1">
              <div className="rubric-glow absolute rounded-full pointer-events-none" style={{ width: 140, height: 140, top: -20, background: "radial-gradient(circle, rgba(118,57,255,0.25), transparent 70%)", filter: "blur(22px)" }} />
              <span
                className="tabular-nums leading-none relative z-10"
                style={{
                  fontFamily: "'Bricolage Grotesque', 'Heebo', system-ui, sans-serif",
                  fontSize: 64,
                  fontWeight: 800,
                  letterSpacing: "-0.04em",
                  backgroundImage: "linear-gradient(135deg,#7639FF,#00D2FF,#19CEA0)",
                  WebkitBackgroundClip: "text",
                  backgroundClip: "text",
                  color: "transparent",
                  filter: "drop-shadow(0 6px 16px rgba(118,57,255,0.3))",
                }}
              >
                {Math.round(percentage)}%
              </span>
              <span className="text-[11px] font-bold relative z-10" style={{ color: "#8892b0" }}>התקדמות חודשית</span>
            </div>
          </div>

          {/* Leave & sick running balance — same ring language as the KPI cluster above */}
          {rubric && (
            <div className="lh-rise bg-white/70 backdrop-blur-2xl rounded-[32px] p-6 flex flex-col gap-1 border border-white/80 relative overflow-hidden" style={{ animationDelay: "300ms", boxShadow: "0 24px 48px rgba(35,50,100,0.05)" }}>
              <div className="absolute -left-20 -bottom-20 w-72 h-72 rounded-full pointer-events-none" style={{ background: "linear-gradient(to top right, rgba(15,118,110,0.06), rgba(118,57,255,0.06))", filter: "blur(60px)" }} />
              <div className="absolute -right-16 -top-16 w-56 h-56 rounded-full pointer-events-none" style={{ background: "radial-gradient(circle, rgba(0,210,255,0.06), transparent 70%)", filter: "blur(40px)" }} />
              {[
                { top: "10%", left: "12%", d: "0s", s: 4 },
                { top: "78%", left: "88%", d: ".9s", s: 5 },
                { top: "20%", left: "90%", d: "1.6s", s: 3 },
              ].map((sp, si) => (
                <div key={si} className="kpi-sparkle absolute rounded-full pointer-events-none z-10" style={{ top: sp.top, left: sp.left, width: sp.s, height: sp.s, background: "white", boxShadow: "0 0 6px 2px rgba(118,57,255,0.5)", animationDelay: sp.d }} />
              ))}

              <div className="flex items-center gap-2 relative z-10 mb-4">
                <span className="material-symbols-outlined" style={{ color: "#7639FF" }}>event_available</span>
                <h2 className="text-[18px] font-bold" style={{ color: "#101A46" }}>חופש ומחלה</h2>
                <span className="text-[11px] font-medium mr-auto" style={{ color: "#8892b0" }}>יתרה מצטברת</span>
              </div>

              <div className="flex items-center justify-center gap-10 relative z-10 py-1">
                {[
                  {
                    key: "vacation",
                    icon: "beach_access",
                    label: "ימי חופש",
                    used: rubric.vUsed,
                    accrued: rubric.vAccrued,
                    annual: rubric.vAnnual,
                    monthlyRate: rubric.vMonthlyRate,
                    method: settings?.vacation_accrual_method,
                    grad: ["#2563EB", "#60A5FA"],
                    glow: "rgba(37,99,235,0.55)",
                    track: "rgba(37,99,235,0.12)",
                  },
                  {
                    key: "sick",
                    icon: "thermostat",
                    label: "ימי מחלה",
                    used: rubric.sUsed,
                    accrued: rubric.sAccrued,
                    annual: rubric.sAnnual,
                    monthlyRate: rubric.sMonthlyRate,
                    method: settings?.sick_accrual_method,
                    grad: ["#D97706", "#FBBF24"],
                    glow: "rgba(217,119,6,0.55)",
                    track: "rgba(217,119,6,0.14)",
                  },
                ].map((r2) => {
                  const size = 128;
                  const rad = 43;
                  const circ = 2 * Math.PI * rad;
                  const over = r2.used > r2.accrued;
                  const remaining = Math.max(0, r2.accrued - r2.used);
                  // Only flags red once there's actual usage that has consumed the whole balance —
                  // an untouched 0/0 balance (e.g. the first month, nothing accrued yet) is not "waste".
                  const depleted = r2.used > 0.005 && remaining <= 0.005;
                  const pct = r2.accrued > 0 ? Math.min(100, (r2.used / r2.accrued) * 100) : r2.used > 0 ? 100 : 0;
                  const dashoffset = circ * (1 - pct / 100);
                  const grad = depleted ? ["#DC2626", "#F87171"] : r2.grad;
                  const glow = depleted ? "rgba(220,38,38,0.55)" : r2.glow;
                  return (
                    <div key={r2.key} className="flex flex-col items-center gap-3">
                      <div className="rubric-ring relative flex items-center justify-center">
                        <div
                          className="rubric-glow absolute rounded-full pointer-events-none"
                          style={{ width: size + 34, height: size + 34, background: `radial-gradient(circle, ${glow}, transparent 70%)`, filter: "blur(14px)" }}
                        />
                        <div
                          className="relative flex items-center justify-center rounded-full"
                          style={{
                            width: size + 12,
                            height: size + 12,
                            background: "linear-gradient(155deg, rgba(255,255,255,0.92), rgba(210,215,230,0.4))",
                            boxShadow: "0 2px 4px rgba(255,255,255,0.9) inset, 0 -2px 4px rgba(35,50,100,0.06) inset",
                          }}
                        >
                          <div
                            className="absolute z-20 flex items-center justify-center rounded-full"
                            style={{ top: -8, width: 30, height: 30, background: `linear-gradient(155deg, ${grad[0]}, ${grad[1]})`, boxShadow: `0 4px 12px -2px ${glow}, 0 0 0 4px #F8FAFF` }}
                          >
                            <span className="material-symbols-outlined text-white" style={{ fontSize: 17 }}>{r2.icon}</span>
                          </div>
                          <div
                            className="relative flex items-center justify-center rounded-full"
                            style={{ width: size, height: size, background: "linear-gradient(155deg, rgba(255,255,255,0.9), rgba(255,255,255,0.5))", boxShadow: `0 16px 32px -10px ${glow}, inset 0 2px 3px rgba(255,255,255,0.9), inset 0 -3px 6px rgba(35,50,100,0.08)` }}
                          >
                            <svg aria-hidden="true" className="absolute inset-0 w-full h-full" style={{ transform: "rotate(-90deg)" }} viewBox="0 0 100 100">
                              <defs>
                                <linearGradient id={`rubricGrad-${r2.key}`} x1="0%" x2="100%" y1="0%" y2="100%">
                                  <stop offset="0%" stopColor={grad[0]} />
                                  <stop offset="100%" stopColor={grad[1]} />
                                </linearGradient>
                              </defs>
                              <circle cx="50" cy="50" r={rad} fill="none" stroke={r2.track} strokeWidth="6" />
                              <circle cx="50" cy="50" r={rad} fill="none" stroke={`url(#rubricGrad-${r2.key})`} strokeDasharray={circ} strokeDashoffset={dashoffset} strokeLinecap="round" strokeWidth="7" style={{ filter: `drop-shadow(0 2px 6px ${glow})` }} />
                              <circle cx="50" cy="50" r={rad} fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${circ * 0.14} ${circ}`} strokeDashoffset={circ * 0.05} opacity="0.7" style={{ filter: "blur(1.2px)" }} />
                            </svg>
                            <div className="absolute inset-[7px] rounded-full" style={{ background: "rgba(255,255,255,0.55)", backdropFilter: "blur(6px)", boxShadow: "inset 0 3px 6px rgba(35,50,100,0.06), inset 0 -1px 2px rgba(255,255,255,0.8)" }} />
                            <div className="flex flex-col items-center relative z-10">
                              <span
                                className="tabular-nums leading-none"
                                style={{
                                  fontFamily: "'Bricolage Grotesque', 'Heebo', system-ui, sans-serif",
                                  fontSize: 27,
                                  fontWeight: 800,
                                  letterSpacing: "-0.03em",
                                  backgroundImage: `linear-gradient(160deg, ${grad[0]}, ${grad[1]})`,
                                  WebkitBackgroundClip: "text",
                                  backgroundClip: "text",
                                  color: "transparent",
                                  filter: `drop-shadow(0 2px 6px ${glow})`,
                                }}
                              >
                                {remaining.toFixed(2)}
                              </span>
                              <span className="text-[9px] font-bold mt-0.5" style={{ color: "#8892b0" }}>ימים זמינים</span>
                              <span className="text-[10px] font-medium tabular-nums mt-1" style={{ color: "#8892b0" }}>נוצלו {r2.used.toFixed(2)} מתוך {r2.annual.toFixed(1)}</span>
                            </div>
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-col items-center gap-0.5">
                        <span className="text-[12px] font-bold text-[#101A46]">{r2.label}</span>
                        <span className="text-[10px] font-medium tabular-nums" style={{ color: "#8892b0" }}>
                          {r2.method === "monthly" ? `מצטבר ${r2.monthlyRate.toFixed(2)} ליום בחודש` : "מוענק במלואו בתחילת השנה"}
                        </span>
                        {over && (
                          <span className="text-[9px] font-bold mt-0.5" style={{ color: "#ba1a1a" }}>
                            חוסר {(r2.used - r2.accrued).toFixed(2)} ימים — צפוי קיזוז בשכר
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {rubric.minStatus && (
                <div
                  className="relative z-10 mt-3 rounded-2xl px-4 py-3 flex items-center gap-3"
                  style={{
                    background: rubric.minStatus.met ? "rgba(15,118,110,0.06)" : "rgba(255,159,10,0.08)",
                    border: `1px solid ${rubric.minStatus.met ? "rgba(15,118,110,0.16)" : "rgba(255,159,10,0.22)"}`,
                  }}
                >
                  <span className="material-symbols-outlined" style={{ color: rubric.minStatus.met ? "#0F766E" : "#B45309", fontSize: 20 }}>
                    {rubric.minStatus.met ? "verified" : "warning"}
                  </span>
                  <p className="text-[11.5px] font-medium leading-snug" style={{ color: "#101A46" }}>
                    {rubric.minStatus.met
                      ? `ניצלת ${rubric.minStatus.usedThisYear.toFixed(1)} ימי חופש השנה — עמדת בחובת המינימום (${rubric.minStatus.required.toFixed(1)} ימים).`
                      : `חובה לנצל ${rubric.minStatus.required.toFixed(1)} ימי חופש השנה, ניצלת עד כה ${rubric.minStatus.usedThisYear.toFixed(1)} — נותרו ${rubric.minStatus.remaining.toFixed(1)} ימים לניצול עד סוף השנה.`}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* The latest finished day's message — what that day earned, in plain words */}
          {latestFinished && latestMsg && latestMsg.lines.length > 0 && (
            <div
              className="lh-rise rounded-[26px] p-5 flex items-center gap-4 relative overflow-hidden"
              style={{ animationDelay: "300ms", background: "#fff", boxShadow: "0 12px 34px -14px rgba(35,50,100,0.2)", borderInlineStart: `4px solid ${latestMsg.isMixed ? "#7639FF" : STATUS_META[latestMsg.category].grad[0]}` }}
            >
              <div className="flex flex-col items-center shrink-0" style={{ width: 46 }}>
                <span className="text-[22px] font-extrabold leading-none tabular-nums" style={{ color: "#101A46" }}>{new Date(`${latestFinished.date}T00:00:00`).getDate()}</span>
                <span className="text-[10.5px] font-bold mt-1" style={{ color: "#8892b0" }}>{latestFinished.date === todayStr ? "היום" : MONTH_HE[new Date(`${latestFinished.date}T00:00:00`).getMonth()]}</span>
              </div>
              <div className="flex-1 min-w-0 flex flex-col gap-1">
                {latestMsg.lines.map((l) => (
                  <span key={l} className="text-[13px] font-semibold leading-snug" style={{ color: "#101A46" }}>{l}</span>
                ))}
              </div>
              <span dir="ltr" className="tabular-nums text-[16px] font-bold shrink-0" style={{ fontFamily: "'Space Grotesk', system-ui, sans-serif", color: latestMsg.pay > 0.5 ? "#0F766E" : "#8892b0" }}>
                +₪{Math.round(latestMsg.pay).toLocaleString("he-IL")}
              </span>
            </div>
          )}

          {/* Workday rows — real recent entries */}
          <div className="lh-rise flex flex-col gap-3 mt-4" style={{ animationDelay: "320ms" }}>
            <div className="flex justify-between items-end px-2 mb-1">
              <h2 className="text-[24px] leading-[32px] tracking-[-0.01em] font-bold" style={{ color: "#101A46" }}>כרטיס נוכחות</h2>
            </div>
            <div className="flex flex-col gap-2.5">
              {recentDays.length === 0 && (
                <div className="text-center py-8 text-[14px]" style={{ color: "#8892b0" }}>אין עדיין רישומים בחודש הזה. לחץ על "נכנסתי עכשיו" כדי להתחיל.</div>
              )}
              {recentDays.map((entry) => {
                const date = new Date(`${entry.date}T00:00:00`);
                const isToday = entry.date === todayStr;
                const isMixed = !!entry.dayParts?.length;
                const isOff = !isMixed && (entry.status === "sick" || entry.status === "vacation" || entry.status === "holiday" || entry.status === "off");
                const statusMeta = isOff ? STATUS_META[entry.status as DayStatus] : null;
                const target = getEffectiveDailyTarget(entry.date, entry, settings);
                const worked = getCountedHours(entry);
                const displayedDayHours = getDisplayHours(entry, target);
                const diff = worked - target;
                // A shift that's still open (clocked in, not yet out) hasn't been judged short or
                // long yet — getCountedHours deliberately returns 0 for the running segment, so
                // showing "חוסר" against the FULL daily target here would flag every single open
                // shift as maximally short the instant it starts, which is exactly backwards.
                const isInProgress = !isMixed && (entry.status === "worked" || !entry.status) && !!entry.start_time && !entry.end_time;
                // How much of a plain (non-mixed) leave day went unpaid — either the whole request
                // (balance was already at 0) or a declined holiday remainder — so the exact reason
                // and the ₪ cost are always visible, never silently folded into "0 hours" alone.
                const plainUnpaidHours = !isMixed && isOff
                  ? entry.status === "holiday"
                    ? entry.remainderPaid === false
                      ? Math.max(0, target - effectiveDayFraction(entry, target) * target)
                      : 0
                    : entry.paid === false
                      ? (entry.leaveHours !== undefined ? entry.leaveHours : fractionMultiplier(entry.fraction) * target)
                      : 0
                  : 0;
                // A "יום מגוון" day (e.g. an overflow-split leave day) may hold two slices of the
                // SAME category — one paid from the balance, one unpaid for the exact excess —
                // grouped here so the card shows one "מחלה" line with its own unpaid sub-line,
                // instead of two same-labeled chips that don't read as a single request.
                const mixedGroups = isMixed
                  ? (() => {
                      const map = new Map<string, { total: number; unpaid: number }>();
                      for (const p of entry.dayParts!) {
                        const g = map.get(p.category) || { total: 0, unpaid: 0 };
                        g.total += p.hours || 0;
                        if (p.paid === false) g.unpaid += p.hours || 0;
                        map.set(p.category, g);
                      }
                      return [...map.entries()] as [DayStatus, { total: number; unpaid: number }][];
                    })()
                  : [];
                return (
                  <div
                    key={entry.date}
                    onClick={() => openDayModal(date, entry)}
                    className={`${isToday ? "bg-white/60" : "bg-white/40"} backdrop-blur-md rounded-[20px] p-4 flex justify-between items-center shadow-sm border cursor-pointer hover:bg-white/80 transition-colors relative overflow-hidden`}
                    style={{ borderColor: isToday ? "rgba(255,255,255,0.8)" : "rgba(255,255,255,0.6)" }}
                  >
                    {isToday && <div className="absolute right-0 top-1/4 bottom-1/4 w-1 rounded-r-full" style={{ background: "#7639FF" }} />}
                    <div className="flex flex-col pl-4 pr-3">
                      <span className="text-[16px] font-bold" style={{ color: "#101A46" }}>{date.getDate()} ב{MONTH_HE[date.getMonth()]}</span>
                      <span
                        className="text-[11px] font-bold flex items-center gap-1.5"
                        style={{ color: isMixed ? "#7639FF" : statusMeta ? statusMeta.grad[0] : isToday ? "#7639FF" : "#46464f" }}
                      >
                        {isMixed && <span className="material-symbols-outlined" style={{ fontSize: 13 }}>grid_view</span>}
                        {statusMeta && <span className="material-symbols-outlined" style={{ fontSize: 13 }}>{statusMeta.icon}</span>}
                        {isMixed
                          ? `${isToday ? "היום · " : ""}יום מגוון`
                          : isOff
                            ? `${isToday ? "היום · " : ""}${(() => {
                                const fl = fractionLabelFor(entry, target);
                                return fl ? `${fl} יום ` : "";
                              })()}${statusMeta?.label}`
                            : isToday
                              ? "היום"
                              : WEEKDAY_HE_LONG[date.getDay()]}
                      </span>
                    </div>
                    <div className="flex items-center gap-5">
                      <div className="flex flex-col items-end gap-1">
                        {isMixed && (
                          <div className="flex flex-col items-end gap-1 max-w-[190px]">
                            <div className="flex flex-wrap gap-1 justify-end">
                              {mixedGroups.map(([cat, g]) => {
                                const pm = STATUS_META[cat];
                                return (
                                  <span key={cat} className="text-[10px] font-bold px-1.5 py-0.5 rounded" style={{ color: pm.grad[0], background: pm.tint }}>
                                    {pm.label} {formatHM(g.total)}
                                  </span>
                                );
                              })}
                            </div>
                            {mixedGroups
                              .filter(([, g]) => g.unpaid > 0.01)
                              .map(([cat, g]) => (
                                <span key={`${cat}-unpaid`} className="text-[10px] font-bold" style={{ color: "#DC2626" }}>
                                  {formatHM(g.unpaid)} לא משולם - {moneyHe(unpaidAmountFor(entry.date, g.unpaid))}
                                </span>
                              ))}
                          </div>
                        )}
                        {!isOff && !isMixed && (
                          <span className="text-[13px] font-medium text-[#46464f] tabular-nums" dir="ltr">
                            {entry.segments && entry.segments.length > 1
                              ? entry.segments.map((seg) => `${seg.start}-${seg.end ?? "?"}`).join(", ")
                              : `${entry.start_time || "--:--"} - ${entry.end_time || "--:--"}`}
                          </span>
                        )}
                        {plainUnpaidHours > 0.01 && (
                          <span className="text-[10px] font-bold" style={{ color: "#DC2626" }}>
                            {formatHM(plainUnpaidHours)} לא משולם - {moneyHe(unpaidAmountFor(entry.date, plainUnpaidHours))}
                          </span>
                        )}
                        {!isOff && isInProgress && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded mt-0.5" style={{ color: "#7639FF", background: "rgba(118,57,255,0.06)" }}>
                            במהלך המשמרת
                          </span>
                        )}
                        {!isOff && !isMixed && !isInProgress && diff > 0.01 && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded mt-0.5" style={{ color: "#003DAA", background: "rgba(0,61,170,0.05)" }}>
                            <span dir="ltr">{formatHM(diff)}+</span> עודף
                          </span>
                        )}
                        {!isOff && !isMixed && !isInProgress && diff < -0.01 && !entry.deficitCoveredBy && (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded mt-0.5" style={{ color: "#ba1a1a", background: "rgba(186,26,26,0.05)" }}>
                            <span dir="ltr">{formatHM(-diff)}-</span> חוסר
                          </span>
                        )}
                        {!isOff && entry.deficitCoveredBy && (
                          <span
                            className="text-[11px] font-bold px-2 py-0.5 rounded mt-0.5"
                            style={{ color: STATUS_META[entry.deficitCoveredBy].grad[0], background: STATUS_META[entry.deficitCoveredBy].tint }}
                          >
                            כוסה ב{entry.deficitCoveredBy === "vacation" ? "חופש" : "מחלה"}
                          </span>
                        )}
                      </div>
                      <span className="text-[24px] font-bold tabular-nums" style={{ color: "#101A46", minWidth: 64, textAlign: "left" }}>{formatHM(displayedDayHours)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
            {allMonthDays.length > 5 && (
              <button
                onClick={() => setAttendanceExpanded((v) => !v)}
                className="mx-auto mt-4 px-6 py-2.5 rounded-full bg-white/60 backdrop-blur-md border border-white shadow-sm hover:bg-white/80 transition-colors text-[13px] font-bold flex items-center gap-2"
                style={{ color: "#101A46" }}
              >
                {attendanceExpanded ? "כווץ" : `הרחב · כל ${allMonthDays.length} הימים בחודש`}
                <span className="material-symbols-outlined text-[18px] transition-transform duration-300" style={{ transform: attendanceExpanded ? "rotate(180deg)" : "none" }}>
                  expand_more
                </span>
              </button>
            )}
          </div>
        </div>
      </main>

      <LHBottomNav active="home" foodEnabled={!!settings.food_card_enabled} />

      <DayDetailModal
        date={dayModalDate}
        entry={dayModalEntry}
        settings={settings}
        onClose={() => setDayModalDate(null)}
        onSaved={refresh}
        onSettingsUpdated={setSettings}
      />

      <ClockInEditModal
        open={clockInEditOpen}
        date={new Date()}
        entry={todayEntry}
        onClose={() => setClockInEditOpen(false)}
        onSaved={refresh}
      />

      <QuickDayMarkModal
        open={quickMarkKind !== null}
        kind={quickMarkKind}
        date={new Date()}
        existingEntry={todayEntry}
        isClockedIn={isClockedIn}
        settings={settings}
        onClose={() => setQuickMarkKind(null)}
        onSaved={refresh}
        onSettingsUpdated={setSettings}
      />

      <CholHamoedModal
        open={cholHamoedOpen}
        date={new Date()}
        existingEntry={todayEntry}
        settings={settings}
        onClose={() => setCholHamoedOpen(false)}
        onSaved={refresh}
        onSettingsUpdated={setSettings}
        onStartWork={(targetHours) => doClockIn(undefined, undefined, targetHours)}
      />

      {offDayPrompt && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center px-6" style={{ background: "rgba(16,26,70,0.5)", backdropFilter: "blur(4px)" }} onClick={() => setOffDayPrompt(false)}>
          <div
            className="lh-rise w-full max-w-[360px] rounded-[32px] p-6 flex flex-col gap-4 relative overflow-hidden"
            style={{ background: "linear-gradient(180deg, rgba(255,255,255,0.97), rgba(248,250,255,0.99))", backdropFilter: "blur(30px)", boxShadow: "0 30px 70px -15px rgba(16,26,70,0.35)", border: "1px solid rgba(255,255,255,0.85)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="absolute -top-14 -right-14 w-40 h-40 rounded-full pointer-events-none" style={{ background: "radial-gradient(circle, rgba(217,119,6,0.25), transparent 70%)", filter: "blur(20px)" }} />
            <div className="flex items-center gap-3 relative z-10">
              <div className="w-12 h-12 rounded-full flex items-center justify-center shrink-0" style={{ background: "linear-gradient(155deg,#D97706,#FBBF24)", boxShadow: "0 10px 24px -8px rgba(217,119,6,0.5)" }}>
                <span className="material-symbols-outlined text-white" style={{ fontSize: 24 }}>event_busy</span>
              </div>
              <div>
                <h3 className="text-[16px] font-bold" style={{ color: "#101A46" }}>היום מוגדר כיום לא עובד</h3>
                <p className="text-[12px]" style={{ color: "#8892b0" }}>{WEEKDAY_HE_LONG[new Date().getDay()]} אינו יום עבודה בלוח שלך</p>
              </div>
            </div>
            <p className="text-[13px] relative z-10" style={{ color: "#46464f" }}>
              רוצה לעבוד היום בכל זאת, באופן חד-פעמי? כל השעות שתעבוד היום ייחשבו שעות נוספות ({overtimeTiersSummary}), כי היעד היומי הרגיל של יום זה הוא 0.
            </p>
            <div className="relative z-10">
              <label className="text-[11px] font-bold block mb-1" style={{ color: "#46464f" }}>כמה שעות אתה מתכנן לעבוד היום?</label>
              <input
                type="number"
                step="0.5"
                min="0.5"
                value={offDayHoursInput}
                onChange={(e) => setOffDayHoursInput(e.target.value)}
                className="w-full h-11 rounded-2xl px-4 text-[16px] font-bold outline-none"
                style={{ background: "#fff", border: "1px solid #e4e1e6", color: "#101A46" }}
              />
            </div>
            <div className="flex gap-2 relative z-10 mt-1">
              <button onClick={() => setOffDayPrompt(false)} className="flex-1 h-11 rounded-2xl font-bold" style={{ background: "rgba(35,50,100,0.06)", color: "#46464f" }}>
                ביטול
              </button>
              <button
                onClick={confirmOffDayClockIn}
                className="flex-1 h-11 rounded-2xl font-bold text-white"
                style={{ background: "linear-gradient(155deg,#D97706,#FBBF24)", boxShadow: "0 14px 30px -10px rgba(217,119,6,0.5)" }}
              >
                כן, התחל עבודה
              </button>
            </div>
          </div>
        </div>
      )}

      {partTimeHoursPrompt && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center px-6" style={{ background: "rgba(16,26,70,0.5)", backdropFilter: "blur(4px)" }} onClick={() => setPartTimeHoursPrompt(false)}>
          <div
            className="lh-rise w-full max-w-[360px] rounded-[32px] p-6 flex flex-col gap-4 relative overflow-hidden"
            style={{ background: "linear-gradient(180deg, rgba(255,255,255,0.97), rgba(248,250,255,0.99))", backdropFilter: "blur(30px)", boxShadow: "0 30px 70px -15px rgba(16,26,70,0.35)", border: "1px solid rgba(255,255,255,0.85)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="absolute -top-14 -right-14 w-40 h-40 rounded-full pointer-events-none" style={{ background: "radial-gradient(circle, rgba(118,57,255,0.25), transparent 70%)", filter: "blur(20px)" }} />
            <div className="flex items-center gap-3 relative z-10">
              <div className="w-12 h-12 rounded-full flex items-center justify-center shrink-0" style={{ background: "linear-gradient(155deg,#7639FF,#00D2FF)", boxShadow: "0 10px 24px -8px rgba(118,57,255,0.5)" }}>
                <span className="material-symbols-outlined text-white" style={{ fontSize: 24 }}>schedule</span>
              </div>
              <div>
                <h3 className="text-[16px] font-bold" style={{ color: "#101A46" }}>כמה שעות אתה רוצה לעבוד היום?</h3>
                <p className="text-[12px]" style={{ color: "#8892b0" }}>משרה חלקית · אפשר גם בלי לקבוע מראש</p>
              </div>
            </div>
            <div className="relative z-10">
              <input
                type="number"
                step="0.5"
                min="0.5"
                value={partTimeHoursInput}
                onChange={(e) => setPartTimeHoursInput(e.target.value)}
                placeholder="לדוגמה: 4"
                className="w-full h-11 rounded-2xl px-4 text-[16px] font-bold outline-none"
                style={{ background: "#fff", border: "1px solid #e4e1e6", color: "#101A46" }}
              />
            </div>
            <div className="flex gap-2 relative z-10 mt-1">
              <button
                onClick={() => confirmPartTimeClockIn(false)}
                className="flex-1 h-11 rounded-2xl font-bold"
                style={{ background: "rgba(35,50,100,0.06)", color: "#46464f" }}
              >
                לא מוגדר
              </button>
              <button
                onClick={() => confirmPartTimeClockIn(true)}
                className="flex-1 h-11 rounded-2xl font-bold text-white"
                style={{ background: "linear-gradient(155deg,#7639FF,#00D2FF)", boxShadow: "0 14px 30px -10px rgba(118,57,255,0.5)" }}
              >
                התחלת עבודה
              </button>
            </div>
          </div>
        </div>
      )}

      {eveningConfirmOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center px-6" style={{ background: "rgba(16,26,70,0.5)", backdropFilter: "blur(4px)" }} onClick={() => setEveningConfirmOpen(false)}>
          <div
            className="lh-rise w-full max-w-[360px] rounded-[32px] p-6 flex flex-col gap-4 relative overflow-hidden"
            style={{ background: "linear-gradient(180deg, rgba(255,255,255,0.97), rgba(248,250,255,0.99))", backdropFilter: "blur(30px)", boxShadow: "0 30px 70px -15px rgba(16,26,70,0.35)", border: "1px solid rgba(255,255,255,0.85)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="absolute -top-14 -right-14 w-40 h-40 rounded-full pointer-events-none" style={{ background: "radial-gradient(circle, rgba(76,58,168,0.25), transparent 70%)", filter: "blur(20px)" }} />
            <div className="flex items-center gap-3 relative z-10">
              <div className="w-12 h-12 rounded-full flex items-center justify-center shrink-0" style={{ background: "linear-gradient(135deg,#1B1440,#4C3AA8,#7639FF)", boxShadow: "0 10px 24px -8px rgba(76,58,168,0.5)" }}>
                <span className="material-symbols-outlined text-white" style={{ fontSize: 22, fontVariationSettings: "'FILL' 1" }}>bedtime</span>
              </div>
              <div>
                <h3 className="text-[16px] font-bold" style={{ color: "#101A46" }}>בטוח שזו משמרת ערב?</h3>
                <p className="text-[12px]" style={{ color: "#8892b0" }}>עכשיו לפני הצהריים — משמרת ערב היא בדרך כלל בשעות הערב</p>
              </div>
            </div>
            <p className="text-[13px] relative z-10" style={{ color: "#46464f" }}>
              משמרת ערב מחשבת את היעד היומי לפי מספר השעות שהגדרת בהגדרות למשמרת ערב, במקום היעד הרגיל של היום. אם לחצת בטעות, בטלו ותלחצו על "נכנסתי עכשיו" הרגיל.
            </p>
            <div className="flex gap-2 relative z-10 mt-1">
              <button onClick={() => setEveningConfirmOpen(false)} className="flex-1 h-11 rounded-2xl font-bold" style={{ background: "rgba(35,50,100,0.06)", color: "#46464f" }}>
                ביטול
              </button>
              <button
                onClick={() => {
                  setEveningConfirmOpen(false);
                  handleClockIn(true);
                }}
                className="flex-1 h-11 rounded-2xl font-bold text-white"
                style={{ background: "linear-gradient(135deg,#1B1440,#4C3AA8,#7639FF)", boxShadow: "0 14px 30px -10px rgba(76,58,168,0.5)" }}
              >
                כן, משמרת ערב
              </button>
            </div>
          </div>
        </div>
      )}

      <Dialog open={overtimeInfoOpen} onOpenChange={setOvertimeInfoOpen}>
        <DialogContent className="max-w-md rounded-[28px] p-6" style={{ background: "#F8FAFF" }} dir="rtl">
          <DialogHeader>
            <div className="flex items-center gap-2.5 justify-end">
              <DialogTitle style={{ color: "#101A46" }}>שעות נוספות שנצברו החודש</DialogTitle>
              <div className="w-9 h-9 rounded-full flex items-center justify-center shrink-0" style={{ background: "linear-gradient(155deg,#00A8CC,#00D2FF)" }}>
                <span className="material-symbols-outlined text-white text-[18px]">sync_alt</span>
              </div>
            </div>
          </DialogHeader>
          <div className="flex items-baseline gap-2 mt-2">
            <span
              className="tabular-nums leading-none"
              dir="ltr"
              style={{ fontFamily: "'Bricolage Grotesque', 'Heebo', system-ui, sans-serif", fontSize: 40, fontWeight: 800, letterSpacing: "-0.02em", color: "#00A8CC" }}
            >
              {formatHM(accruedOvertimeThisMonth)}
            </span>
            <span className="text-[13px] font-bold" style={{ color: "#8892b0" }}>שעות</span>
            <span className="tabular-nums text-[16px] font-bold mr-1" style={{ color: "#00A8CC" }}>{`₪${Math.round(accruedOvertimePayThisMonth).toLocaleString("he-IL")}`}</span>
          </div>
          <p className="text-[12.5px] leading-relaxed mt-2" style={{ color: "#8892b0" }}>
            אצלך שעות נוספות משולמות בתלוש של החודש שאחרי — השעות האלה לא נכללות בתחזית של החודש הנוכחי, ויופיעו ישירות תחת "שעות נוספות" ויתווספו למשכורת בתלוש {nextPayoutMonthLabel}.
          </p>
          <button
            onClick={() => { setOvertimeInfoOpen(false); navigate("/design-preview/reports"); }}
            className="w-full h-11 rounded-2xl font-bold text-white mt-3 flex items-center justify-center gap-1.5"
            style={{ background: "linear-gradient(155deg,#00A8CC,#00D2FF)" }}
          >
            לפירוט המלא בדוחות
            <span className="material-symbols-outlined text-[18px]">chevron_left</span>
          </button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
