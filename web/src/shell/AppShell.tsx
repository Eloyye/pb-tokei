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
import { isOperatorWorkspace, isWorkspace, WORKSPACE_LABELS, WORKSPACES } from "../lib/workspaces";
import { teamsLabel } from "../routes/teams";
import { GameSwitcher } from "./GameSwitcher";
import { GameTabsSlotContext } from "./gameTabsSlot";
import { OpenHelpContext } from "./help";
import { keepButtonKeysLocal } from "./keepButtonKeysLocal";
import { QuitBar } from "./QuitBar";
import { listenForRallyLogSwitch, OpenRallyLogPickerContext, rallyLogFileName } from "./rallyLog";
import { RallyLogPicker } from "./RallyLogPicker";
import { type OpenSettings, OpenSettingsContext, type SettingsSectionId } from "./settings";
import { SettingsDialog } from "./SettingsDialog";
import { TabBall, TabLabel, TopBarIcon } from "./TopBarIcon";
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
  const [gameTabsSlot, setGameTabsSlot] = useState<HTMLElement | null>(null);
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
              gameTabsSlot={setGameTabsSlot}
            />
            <GameTabsSlotContext.Provider value={gameTabsSlot}>
              <Outlet />
            </GameTabsSlotContext.Provider>
            <QuitBar />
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
  { to: "/", label: "Matches" },
  { to: "/players", label: "Players" },
  { to: "/teams", label: "Teams" },
  { to: "/leaderboard", label: "Leaderboard" },
  { to: "/compare", label: "Compare" },
] as const;

function TopBar({
  onHelp,
  onPicker,
  onSettings,
  rallyLog,
  gameTabsSlot,
}: {
  onHelp: () => void;
  onPicker: () => void;
  onSettings: () => void;
  rallyLog: RallyLogQuery;
  gameTabsSlot: (element: HTMLElement | null) => void;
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
        {matchId !== undefined &&
          workspace !== undefined &&
          isWorkspace(workspace) &&
          (isOperatorWorkspace(workspace) ? (
            <div className="game-tabs-slot" ref={gameTabsSlot} />
          ) : (
            <GameSwitcher matchId={matchId} workspace={workspace} />
          ))}
      </div>
      {matchId === undefined ? (
        <nav className="workspace-tabs" aria-label="Dashboard">
          {DASHBOARD_TABS.map(({ to, label }) => (
            <Link
              className="topbar-icon"
              key={to}
              to={to}
              aria-label={label}
              activeOptions={{ exact: to === "/" }}
              inactiveProps={to === "/" && isNewMatch ? { "aria-current": "page" } : undefined}
            >
              <TabLabel name={label} label={label} />
            </Link>
          ))}
          <TabBall />
        </nav>
      ) : (
        <nav className="workspace-tabs" aria-label="Workspaces">
          {WORKSPACES.map((w) => (
            <Link
              className="topbar-icon"
              key={w}
              to="/matches/$matchId/$workspace"
              params={{ matchId, workspace: w }}
              aria-label={WORKSPACE_LABELS[w]}
              aria-current={w === workspace ? "page" : undefined}
            >
              <TabLabel name={w} label={WORKSPACE_LABELS[w]} />
            </Link>
          ))}
          <TabBall />
        </nav>
      )}
      <div className="topbar-right">
        <RallyLogButton rallyLog={rallyLog} onPicker={onPicker} />
        <button
          type="button"
          className="topbar-icon"
          onKeyDown={keepButtonKeysLocal}
          onClick={onHelp}
          aria-keyshortcuts="?"
          aria-label="Keyboard shortcuts"
        >
          <TopBarIcon name="help" />
        </button>
        <button
          type="button"
          className="topbar-icon"
          onKeyDown={keepButtonKeysLocal}
          aria-label="Settings"
          aria-haspopup="dialog"
          onClick={(event) => {
            // Some browsers leave focus on the page after a click. Focus the gear for modal return.
            event.currentTarget.focus();
            onSettings();
          }}
        >
          <TopBarIcon name="settings" />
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
