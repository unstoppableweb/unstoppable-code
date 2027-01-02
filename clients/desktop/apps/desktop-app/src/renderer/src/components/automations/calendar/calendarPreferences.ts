import { LEGACY_AUTOMATIONS_VIEW_MODE_KEY } from '@/lib/navigation/workflows-target';

export type AutomationsViewMode = 'list' | 'calendar';

export type CalendarView = 'day' | 'week' | 'month' | 'schedule';

const VIEW_MODE_KEY = LEGACY_AUTOMATIONS_VIEW_MODE_KEY;
const CALENDAR_VIEW_KEY = 'canopy.automations.calendarView';

const VIEW_MODES: readonly AutomationsViewMode[] = ['list', 'calendar'];
const CALENDAR_VIEWS: readonly CalendarView[] = [
  'day',
  'week',
  'month',
  'schedule',
];

function isViewMode(value: string | null): value is AutomationsViewMode {
  return value !== null && VIEW_MODES.some((mode) => mode === value);
}

function isCalendarView(value: string | null): value is CalendarView {
  return value !== null && CALENDAR_VIEWS.some((view) => view === value);
}

export function loadViewMode(): AutomationsViewMode {
  try {
    const raw = localStorage.getItem(VIEW_MODE_KEY);
    if (isViewMode(raw)) {
      return raw;
    }
  } catch {}
  return 'list';
}

export function saveViewMode(mode: AutomationsViewMode): void {
  try {
    localStorage.setItem(VIEW_MODE_KEY, mode);
  } catch {}
}

export function loadCalendarView(): CalendarView {
  try {
    const raw = localStorage.getItem(CALENDAR_VIEW_KEY);
    if (isCalendarView(raw)) {
      return raw;
    }
  } catch {}
  return 'week';
}

export function saveCalendarView(view: CalendarView): void {
  try {
    localStorage.setItem(CALENDAR_VIEW_KEY, view);
  } catch {}
}
