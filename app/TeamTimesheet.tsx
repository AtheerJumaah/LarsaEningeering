"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";

type Employee = { id: string; name: string };

type Session = {
  uid: string;
  date: string;
  mode: string;
  clockIn: string;
  clockOut: string;
  hours: number;
  presenceHours: number;
  breakHours: number;
  open: boolean;
  ongoing?: boolean;
  stale?: boolean;
  unclosed?: boolean;
  long?: boolean;
  adjusted?: boolean;
};

type BoardWindow = Window & {
  updateTeamTimesheet?: (people: Employee[], sessions: Session[], firstDay: number, zone: string) => void;
};

export function TeamTimesheet({ people, sessions, firstDay, dark, zone }: {
  people: Employee[];
  sessions: Session[];
  firstDay: number;
  dark: boolean;
  zone: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lastBoardData = useRef<{ view: BoardWindow; people: Employee[]; sessions: Session[]; firstDay: number; zone: string } | null>(null);
  const boardPeople = useMemo(() => people.map(({ id, name }) => ({ id, name })), [people]);
  const boardSessions = useMemo(() => {
    const allowed = new Set(boardPeople.map(({ id }) => id));
    return sessions.filter(({ uid }) => allowed.has(uid));
  }, [boardPeople, sessions]);

  useLayoutEffect(() => {
    const element = frame.current;
    if (!element || !loaded) return;
    const view = element.contentWindow as BoardWindow | null;
    const body = element.contentDocument?.body;
    if (!view?.updateTeamTimesheet || !body) {
      setFailed(true);
      return;
    }
    body.classList.toggle("dark", dark);
    const prior = lastBoardData.current;
    if (prior?.view !== view || prior.people !== boardPeople || prior.sessions !== boardSessions || prior.firstDay !== firstDay || prior.zone !== zone) {
      view.updateTeamTimesheet(boardPeople, boardSessions, firstDay, zone);
      lastBoardData.current = { view, people: boardPeople, sessions: boardSessions, firstDay, zone };
    }
    const fit = () => { element.style.height = `${Math.ceil(body.getBoundingClientRect().height)}px`; };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(body);
    return () => observer.disconnect();
  }, [boardPeople, boardSessions, dark, firstDay, loaded, zone]);

  return <section aria-label="Team Timesheets">
    {failed ? (
      <div className="report-panel" role="status">
        <p>Team Timesheets could not load.</p>
        <button type="button" className="chart-print" onClick={() => {
          setLoaded(0);
          setFailed(false);
          setAttempt((value) => value + 1);
        }}>Try again</button>
      </div>
    ) : (
      <iframe key={attempt} ref={frame} title="Team Timesheet board" className="team-timesheet-frame"
        src="/engines/team-timesheet.html" onLoad={() => setLoaded((value) => value + 1)} />
    )}
  </section>;
}
