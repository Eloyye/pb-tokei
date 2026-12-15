import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useMatch, useParams } from "@tanstack/react-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  getMatch,
  getRallyLog,
  getTabRallyLog,
  type RallyLogInfo,
  subscribeTabRallyLog,
} from "../api/client";
import { isTextEntry } from "../lib/keymap";
import { WORKSPACE_LABELS, WORKSPACES } from "../lib/workspaces";
import { teamsLabel } from "../routes/teams";
import { OpenHelpContext } from "./help";
import { listenForRallyLogSwitch, OpenRallyLogPickerContext, rallyLogFileName } from "./rallyLog";
import { RallyLogPicker } from "./RallyLogPicker";
import { type OpenSettings, OpenSettingsContext, type SettingsSectionId } from "./settings";
import { SettingsDialog } from "./SettingsDialog";
import { ShortcutSheet } from "./ShortcutSheet";

/** The frame around every page, with keyboard shortcuts, Settings, and the Rally Log picker. */
export function AppShell() {
  const [helpOpen, setHelpOpen] = useState(false);
  const openHelp = () => setHelpOpen(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // In memory only, so a fresh page load starts on the first section.
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>("appearance");
  const openSettings: OpenSettings = (section) => {
    if (section) setSettingsSection(section);
    setSettingsOpen(true);
  };
  const settingsDialog = useRef<HTMLDialogElement>(null);
  // Null until the operator opens or closes the picker: it starts open when no Rally Log is.
  const [pickerChoice, setPickerChoice] = useState<boolean | null>(null);
  const openPicker = () => setPickerChoice(true);
  const queryClient = useQueryClient();
  // Refetched on every focus so a tab notices another tab's switch (ADR 0008).
  const rallyLog = useQuery({
    queryKey: ["rally-log"],
    queryFn: getRallyLog,
    refetchOnWindowFocus: "always",
  });
  const noRallyLog = rallyLog.data !== undefined && rallyLog.data.path === null;
  // The Rally Log query can finish while Settings is open.
  const pickerOpen = !settingsOpen && (pickerChoice ?? noRallyLog);

  // Another tab switched Rally Log: look again, so this tab can tell it is now stale.
  useEffect(
    () =>
      listenForRallyLogSwitch(
        () => void queryClient.invalidateQueries({ queryKey: ["rally-log"] }),
      ),
    [queryClient],
  );

  useEffect(() => {
    const captureOutsideSettings = (event: KeyboardEvent) => {
      const dialog = settingsDialog.current;
      if (!dialog?.open) return false;
      if (!(event.target instanceof Node && dialog.contains(event.target))) {
        event.stopPropagation();
      }
      return true;
    };
    // Capture phase keeps keys outside the dialogs from reaching the workspace shortcuts.
    const onKeyDown = (event: KeyboardEvent) => {
      if (captureOutsideSettings(event)) return;
      if (pickerOpen) {
        // Typing, Enter and Esc are left to the picker's own field, form and dialog.
        if (event.key !== "Tab") event.stopPropagation();
        return;
      }
      if (helpOpen) {
        if (event.key === "Tab") return;
        event.stopPropagation();
        if (event.key === "Escape" || event.key === "?") {
          event.preventDefault();
          setHelpOpen(false);
        }
        return;
      }
      if (event.key === "?" && !event.ctrlKey && !event.metaKey && !isTextEntry(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        setHelpOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", captureOutsideSettings, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", captureOutsideSettings, true);
    };
  }, [helpOpen, pickerOpen]);

  return (
    <OpenHelpContext.Provider value={openHelp}>
      <OpenSettingsContext.Provider value={openSettings}>
        <OpenRallyLogPickerContext.Provider value={openPicker}>
          <div className="app">
            <TopBar
              onHelp={openHelp}
              onPicker={openPicker}
              onSettings={openSettings}
              rallyLog={rallyLog}
            />
            <Outlet />
          </div>
          {helpOpen && <ShortcutSheet onClose={() => setHelpOpen(false)} />}
          {settingsOpen && (
            <SettingsDialog
              dialogRef={settingsDialog}
              section={settingsSection}
              onSectionChange={setSettingsSection}
              onClose={() => setSettingsOpen(false)}
            />
          )}
          {pickerOpen && (
            <RallyLogPicker rallyLog={rallyLog.data} onClose={() => setPickerChoice(false)} />
          )}
        </OpenRallyLogPickerContext.Provider>
      </OpenSettingsContext.Provider>
    </OpenHelpContext.Provider>
  );
}

interface RallyLogQuery {
  data: RallyLogInfo | undefined;
  error: Error | null;
}

const DASHBOARD_TABS = [
  {
    to: "/",
    label: "Matches",
    icon: (
      <>
        <g transform="rotate(43 12 12)">
          <path d="M9 2h6c2 0 3 1.5 3 3.5v5c0 2.5-2.4 4.5-4.5 5v6h-3v-6C8.4 15 6 13 6 10.5v-5C6 3.5 7 2 9 2Z" />
          <path d="M8 13.8h8" />
        </g>
        <circle cx="18.7" cy="18.6" r="2.65" />
      </>
    ),
  },
  {
    to: "/players",
    label: "Players",
    icon: (
      <>
        <circle cx="12" cy="7.1" r="4.1" />
        <path d="M4.5 21v-1.7c0-3.3 2.9-5.1 7.5-5.1s7.5 1.8 7.5 5.1V21" />
      </>
    ),
  },
  {
    to: "/teams",
    label: "Teams",
    icon: (
      <>
        <circle cx="8.5" cy="7.6" r="3.6" />
        <path d="M1.8 20.5v-1.4c0-3.1 2.6-4.9 6.7-4.9s6.7 1.8 6.7 4.9v1.4M15.1 4.3a3.6 3.6 0 0 1 0 6.7m2.7 3.5c2.8.7 4.4 2.2 4.4 4.6v1.4" />
      </>
    ),
  },
  {
    to: "/leaderboard",
    label: "Leaderboard",
    icon: (
      <path d="M6.3 3h11.4v4.8c0 4-2.6 7.2-5.7 7.2s-5.7-3.2-5.7-7.2zM6 5H2.2c0 4 1.4 6 5.1 6.4M18 5h3.8c0 4-1.4 6-5.1 6.4M12 15v4.7M8 21h8" />
    ),
  },
  {
    to: "/compare",
    label: "Compare",
    icon: <path d="M12 2v20M3 5.5h5M6 12h2m-6 6.5h6M16 5.5h2M16 12h6m-6 6.5h4" strokeWidth="2.3" />,
  },
] as const;

function TopBar({
  onHelp,
  onPicker,
  onSettings,
  rallyLog,
}: {
  onHelp: () => void;
  onPicker: () => void;
  onSettings: () => void;
  rallyLog: RallyLogQuery;
}) {
  const { matchId, workspace } = useParams({ strict: false });
  const isNewMatch = useMatch({ from: "/matches/new", shouldThrow: false, select: () => true });
  const isEditMatch = useMatch({
    from: "/matches/$matchId/edit",
    shouldThrow: false,
    select: () => true,
  });
  const match = useQuery({
    queryKey: ["matches", matchId],
    queryFn: () => getMatch(matchId ?? ""),
    enabled: matchId !== undefined,
  });

  return (
    <header className="topbar">
      <div className="topbar-left">
        <Link to="/" className="brand">
          pb-tokei
        </Link>
        {matchId !== undefined && (
          <nav className="crumbs" aria-label="Breadcrumb">
            <Link to="/">Home</Link>
            {match.data && (
              <>
                <span className="sep">›</span>
                <span>{match.data.tournament}</span>
                <span className="sep">›</span>
                <span className={isEditMatch ? undefined : "here"}>{teamsLabel(match.data)}</span>
                {isEditMatch && (
                  <>
                    <span className="sep">›</span>
                    <span className="here">Edit</span>
                  </>
                )}
              </>
            )}
          </nav>
        )}
      </div>
      {matchId === undefined ? (
        <nav className="workspace-tabs dashboard-tabs" aria-label="Dashboard">
          {DASHBOARD_TABS.map(({ to, label, icon }) => (
            <Link
              key={to}
              to={to}
              aria-label={label}
              activeOptions={{ exact: to === "/" }}
              inactiveProps={to === "/" && isNewMatch ? { "aria-current": "page" } : undefined}
            >
              <svg
                aria-hidden="true"
                width="1.25rem"
                height="1.25rem"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {icon}
              </svg>
            </Link>
          ))}
        </nav>
      ) : (
        <nav className="workspace-tabs" aria-label="Workspaces">
          {WORKSPACES.map((w) => (
            <Link
              key={w}
              to="/matches/$matchId/$workspace"
              params={{ matchId, workspace: w }}
              aria-current={w === workspace ? "page" : undefined}
            >
              {WORKSPACE_LABELS[w]}
            </Link>
          ))}
        </nav>
      )}
      <div className="topbar-right">
        <RallyLogButton rallyLog={rallyLog} onPicker={onPicker} />
        <button
          type="button"
          className="topbar-icon-button"
          onClick={onHelp}
          title="Keyboard shortcuts (?)"
          aria-label="Keyboard shortcuts"
        >
          ?
        </button>
        <button
          type="button"
          className="topbar-icon-button settings-button"
          aria-label="Settings"
          aria-haspopup="dialog"
          title="Settings"
          onKeyDown={(event) => {
            // Workspace shortcuts would consume the button's native keyboard activation.
            if (event.key === "Enter" || event.key === " ") event.stopPropagation();
          }}
          onClick={(event) => {
            // Some browsers leave focus on the page after a click. Focus the gear for modal return.
            event.currentTarget.focus();
            onSettings();
          }}
        >
          <span aria-hidden="true">⚙︎</span>
        </button>
      </div>
    </header>
  );
}

/**
 * The open Rally Log's name (full path on hover), which opens the picker. When the app has
 * switched to another Rally Log since this tab loaded (in another tab), it offers a reload
 * instead, since this tab's requests are now refused.
 */
function RallyLogButton({ rallyLog, onPicker }: { rallyLog: RallyLogQuery; onPicker: () => void }) {
  const tabPath = useSyncExternalStore(subscribeTabRallyLog, getTabRallyLog);
  const serverPath = rallyLog.data?.path;

  if (tabPath !== null && serverPath !== undefined && serverPath !== tabPath) {
    return (
      <button
        type="button"
        className="rally-log-button stale"
        title={`This tab shows ${tabPath}; the app has since switched to ${serverPath ?? "no Rally Log"}`}
        onClick={() => window.location.assign("/")}
      >
        Rally Log switched elsewhere: reload
      </button>
    );
  }
  if (serverPath === null) {
    return (
      <button type="button" className="rally-log-button missing" onClick={onPicker}>
        No Rally Log
      </button>
    );
  }
  if (serverPath !== undefined) {
    return (
      <button
        type="button"
        className="rally-log-button mono"
        title={serverPath}
        aria-label={`Rally Log ${rallyLogFileName(serverPath)}: switch`}
        onClick={onPicker}
      >
        {rallyLogFileName(serverPath)}
      </button>
    );
  }
  if (rallyLog.error) {
    return (
      <button
        type="button"
        className="rally-log-button"
        title={rallyLog.error.message}
        onClick={onPicker}
      >
        unknown Rally Log
      </button>
    );
  }
  return null;
}
