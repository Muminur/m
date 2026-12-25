//! macOS menu bar tray icon for WhisperDesk.
//!
//! Builds the tray icon + menu, emits Tauri events when items are clicked, and
//! exposes [`update_tray_state`] for the frontend to push recording-state changes.

use std::sync::Mutex;

use tauri::{
    image::Image,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Emitter, Manager,
};

/// High-level state the tray icon visualizes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayState {
    Idle,
    Recording,
    Paused,
}

/// Stored references to the menu items so [`update_tray_state`] can toggle
/// their enabled flag without rebuilding the whole menu.
pub struct TrayMenuItems {
    pub start: MenuItem<tauri::Wry>,
    pub pause: MenuItem<tauri::Wry>,
    pub resume: MenuItem<tauri::Wry>,
    pub stop: MenuItem<tauri::Wry>,
}

/// App-managed handle to mutate tray state after setup.
pub struct TrayHandle {
    pub tray_id: tauri::tray::TrayIconId,
    pub items: TrayMenuItems,
    /// State the tray should show; the main thread applies the latest one.
    pub desired: Mutex<TrayState>,
    /// State the tray shows.
    pub current: Mutex<TrayState>,
}

/// Without the speech engine a stopped recording is only saved.
fn stop_label(has_speech_engine: bool) -> &'static str {
    if has_speech_engine {
        "Stop and Transcribe"
    } else {
        "Stop Recording"
    }
}

/// Build the tray, register the click handler, and store the handle in app state.
pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let handle = app.handle();

    let start = MenuItem::with_id(handle, "tray.start", "Start Recording", true, None::<&str>)?;
    let pause = MenuItem::with_id(handle, "tray.pause", "Pause", false, None::<&str>)?;
    let resume = MenuItem::with_id(handle, "tray.resume", "Resume", false, None::<&str>)?;
    let stop = MenuItem::with_id(
        handle,
        "tray.stop",
        stop_label(crate::transcription::engine::is_built_in()),
        false,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(handle)?;
    let float = MenuItem::with_id(
        handle,
        "tray.float",
        "Floating Recorder",
        true,
        None::<&str>,
    )?;
    let show = MenuItem::with_id(handle, "tray.show", "Show WhisperDesk", true, None::<&str>)?;
    // Only macOS has this shortcut. Elsewhere Tauri does not connect the keys of
    // a tray menu to anything, and Windows would show it as "Windows+Q", which
    // opens the system's search.
    let quit_keys = cfg!(target_os = "macos").then_some("Cmd+Q");
    let quit = MenuItem::with_id(handle, "tray.quit", "Quit WhisperDesk", true, quit_keys)?;

    let menu = Menu::with_items(
        handle,
        &[&start, &pause, &resume, &stop, &sep, &float, &show, &quit],
    )?;

    let idle_icon = load_tray_image(handle, TrayState::Idle)?;

    let tray = TrayIconBuilder::with_id("whisperdesk-tray")
        .icon(idle_icon)
        .icon_as_template(false)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(handle_menu_event)
        .build(handle)?;

    app.manage(TrayHandle {
        tray_id: tray.id().clone(),
        items: TrayMenuItems {
            start,
            pause,
            resume,
            stop,
        },
        desired: Mutex::new(TrayState::Idle),
        current: Mutex::new(TrayState::Idle),
    });

    Ok(())
}

fn handle_menu_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id.as_ref();

    // Handle window-show and quit directly in the backend. Routing these
    // through the frontend is unreliable on macOS because once the main
    // window is hidden the webview can be suspended and may not receive
    // events promptly. The backend has direct access to the window handle.
    //
    // For "tray.stop" we ALSO bring the window forward here (before emitting)
    // so the subsequent JS handler — which shows the "Transcribing…" toast,
    // calls transcribe_file, and navigates — runs on an awake, foreground
    // webview. Without this, the user sees no toast, no focus, and no nav.
    match id {
        "tray.show" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            return;
        }
        "tray.quit" => {
            // Saved here as well as on the exit events, because `exit` ends
            // the process without them when the event loop cannot be reached.
            crate::audio::recording::finalize_before_exit(app);
            app.exit(0);
            return;
        }
        "tray.float" => {
            crate::commands::float::show_or_toggle_floating_recorder(app);
            return;
        }
        "tray.pause" => {
            if let Some(manager) =
                app.try_state::<std::sync::Arc<crate::audio::recording::RecordingManager>>()
            {
                if let Err(error) = manager.pause(app) {
                    tracing::error!(error = ?error, "tray pause_recording failed");
                }
            } else {
                tracing::error!("RecordingManager not initialized");
            }
            return;
        }
        "tray.resume" => {
            if let Some(manager) =
                app.try_state::<std::sync::Arc<crate::audio::recording::RecordingManager>>()
            {
                if let Err(error) = manager.resume(app) {
                    tracing::error!(error = ?error, "tray resume_recording failed");
                }
            } else {
                tracing::error!("RecordingManager not initialized");
            }
            return;
        }
        "tray.stop" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            // Disable Stop immediately so a rapid double click cannot enqueue
            // two competing finalization requests before the worker thread
            // publishes the manager's Stopping state.
            update_tray_state(app, TrayState::Idle);
            // Run the actual stop_recording in Rust so it works even when
            // the webview is busy or unresponsive (the in-app Recording
            // panel can hang for reasons unrelated to recording state).
            // Spawn off the menu thread so we don't block the UI event loop.
            let app_clone = app.clone();
            std::thread::spawn(move || {
                let manager = match app_clone
                    .try_state::<std::sync::Arc<crate::audio::recording::RecordingManager>>()
                {
                    Some(m) => m,
                    None => {
                        tracing::error!("RecordingManager not initialized");
                        return;
                    }
                };
                match manager.stop(&app_clone) {
                    Ok(result) => {
                        if let Err(e) = app_clone.emit("tray://record/stopped", &result) {
                            tracing::error!(error = ?e, "failed to emit tray://record/stopped");
                        }
                    }
                    Err(e) => {
                        if crate::audio::recording::is_stale_stop(&e) {
                            tracing::debug!(
                                error = ?e,
                                "ignored stale tray stop after recording became idle"
                            );
                            return;
                        }
                        tracing::error!(error = ?e, "tray stop_recording failed");
                        let _ = app_clone.emit("tray://record/stop-failed", e.to_string());
                    }
                }
            });
            return;
        }
        _ => {}
    }

    // Recording actions that still need frontend state (audio source
    // preference, store-managed status) — emit and let the frontend bridge
    // handle them.
    let event_name = match id {
        "tray.start" => "tray://record/start",
        _ => return,
    };
    if let Err(e) = app.emit(event_name, ()) {
        tracing::error!(event = %event_name, error = ?e, "failed to emit tray event");
    }
}

/// Show the new state in the tray.
///
/// Never waits for the main thread, where tray and menu changes are made: that
/// thread may itself be waiting for a recording to be saved during exit.
pub fn update_tray_state(app: &AppHandle, state: TrayState) {
    let Some(handle) = app.try_state::<TrayHandle>() else {
        tracing::warn!("update_tray_state called before setup_tray");
        return;
    };
    *handle.desired.lock().expect("tray state mutex poisoned") = state;

    let target = app.clone();
    if let Err(e) = app.run_on_main_thread(move || apply_tray_state(&target)) {
        tracing::error!(error = ?e, "failed to schedule tray update");
    }
}

/// Swap the icon and toggle menu item enabled flags. Main thread only.
fn apply_tray_state(app: &AppHandle) {
    let Some(handle) = app.try_state::<TrayHandle>() else {
        return;
    };
    // Read here rather than captured by the caller, so that an update that was
    // queued earlier cannot overwrite a newer state.
    let state = *handle.desired.lock().expect("tray state mutex poisoned");

    let mut current = handle.current.lock().expect("tray state mutex poisoned");
    if *current == state {
        return;
    }
    *current = state;
    drop(current);

    if let Ok(image) = load_tray_image(app, state) {
        if let Some(tray) = app.tray_by_id(&handle.tray_id) {
            if let Err(e) = tray.set_icon(Some(image)) {
                tracing::error!(error = ?e, "failed to set tray icon");
            }
        }
    }

    let (start_enabled, pause_enabled, resume_enabled, stop_enabled) = match state {
        TrayState::Idle => (true, false, false, false),
        TrayState::Recording => (false, true, false, true),
        TrayState::Paused => (false, false, true, true),
    };
    let _ = handle.items.start.set_enabled(start_enabled);
    let _ = handle.items.pause.set_enabled(pause_enabled);
    let _ = handle.items.resume.set_enabled(resume_enabled);
    let _ = handle.items.stop.set_enabled(stop_enabled);
}

fn load_tray_image<M: Manager<tauri::Wry>>(
    manager: &M,
    state: TrayState,
) -> tauri::Result<Image<'static>> {
    let filename = match state {
        TrayState::Idle => "icons/tray-idle.png",
        TrayState::Recording => "icons/tray-recording.png",
        TrayState::Paused => "icons/tray-paused.png",
    };
    let path = manager
        .path()
        .resolve(filename, tauri::path::BaseDirectory::Resource)?;
    Image::from_path(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_state_transitions_are_distinct() {
        assert_ne!(TrayState::Idle, TrayState::Recording);
        assert_ne!(TrayState::Recording, TrayState::Paused);
        assert_ne!(TrayState::Paused, TrayState::Idle);
    }

    #[test]
    fn stop_item_offers_transcription_only_with_a_speech_engine() {
        assert_eq!(stop_label(true), "Stop and Transcribe");
        assert_eq!(stop_label(false), "Stop Recording");
    }
}
