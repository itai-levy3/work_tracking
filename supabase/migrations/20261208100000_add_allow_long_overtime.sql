-- Per-day flag set from the in-shift button "אני יודע שאעשה יותר מ-4 שעות נוספות היום":
-- exempts that day's open shift from the automatic close at target + 4 hours.
alter table worktrack.work_hours
  add column if not exists allow_long_overtime boolean;
