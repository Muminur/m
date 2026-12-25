import { Outlet } from "react-router-dom";
import { Sidebar } from "./Sidebar";
import { ConfirmDialogHost } from "./ConfirmDialog";
import { LibraryList } from "../library/LibraryList";
import { useState, type ReactNode } from "react";

/**
 * macOS draws the title bar over the page (tauri.conf.json: titleBarStyle
 * "Overlay"), so the page has to say where the window can be dragged. Windows
 * and Linux keep their native title bar.
 */
function hasOverlayTitleBar(): boolean {
  return /Macintosh|Mac OS X/.test(navigator.userAgent);
}

export function Layout() {
  const [sidebarWidth, setSidebarWidth] = useState(220);
  const [listWidth, setListWidth] = useState(300);
  const overlayTitleBar = hasOverlayTitleBar();
  const paneColumn = overlayTitleBar ? "flex flex-col " : "";

  return (
    <div
      className={`flex h-screen w-screen overflow-hidden bg-background ${
        // The sidebar and the page headers pad their top to clear the title
        // bar. The drag strips take that space over.
        overlayTitleBar ? "[&_nav.pt-8]:pt-0 [&_.pt-10]:pt-2" : ""
      }`}
    >
      {/* Pane 1: Sidebar */}
      <aside
        className={`${paneColumn}flex-none border-r border-sidebar-border bg-[hsl(var(--sidebar-bg))] overflow-hidden`}
        style={{ width: sidebarWidth }}
      >
        <Pane overlayTitleBar={overlayTitleBar}>
          <Sidebar />
        </Pane>
      </aside>

      {/* Resize handle 1 */}
      <ResizeHandle
        onDrag={(delta) => setSidebarWidth((w) => Math.min(400, Math.max(160, w + delta)))}
      />

      {/* Pane 2: List panel */}
      <div
        className={`${paneColumn}flex-none border-r border-border overflow-hidden`}
        style={{ width: listWidth }}
      >
        <Pane overlayTitleBar={overlayTitleBar}>
          <LibraryList />
        </Pane>
      </div>

      {/* Resize handle 2 */}
      <ResizeHandle
        onDrag={(delta) => setListWidth((w) => Math.min(600, Math.max(200, w + delta)))}
      />

      {/* Pane 3: Detail panel */}
      <main className="flex-1 overflow-hidden flex flex-col min-w-0">
        <Pane overlayTitleBar={overlayTitleBar}>
          <Outlet />
        </Pane>
      </main>

      <ConfirmDialogHost />
    </div>
  );
}

/**
 * A pane's content. Under an overlay title bar it starts with its share of the
 * drag strip: empty, because Tauri looks at the pointer target only, and in the
 * layout flow, so it never lies over a control.
 */
function Pane({ overlayTitleBar, children }: { overlayTitleBar: boolean; children: ReactNode }) {
  if (!overlayTitleBar) return children;
  return (
    <>
      <div data-tauri-drag-region className="h-8 flex-none" />
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
    </>
  );
}

function ResizeHandle({ onDrag }: { onDrag: (delta: number) => void }) {
  return (
    <div
      className="no-drag w-1 cursor-col-resize hover:bg-primary/20 active:bg-primary/40 transition-colors flex-none select-none"
      onMouseDown={(e) => {
        e.preventDefault();
        let lastX = e.clientX;

        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";

        const onMove = (ev: MouseEvent) => {
          const delta = ev.clientX - lastX;
          lastX = ev.clientX;
          onDrag(delta);
        };
        const onUp = () => {
          document.body.style.cursor = "";
          document.body.style.userSelect = "";
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      }}
    />
  );
}
