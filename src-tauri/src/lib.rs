pub mod ai;
pub mod audio;
pub mod batch;
pub mod cloud_transcription;
pub mod commands;
pub mod database;
pub mod diarization;
pub mod dictation;
pub mod error;
pub mod export;
pub mod import;
pub mod integrations;
pub mod keychain;
pub mod logging;
pub mod models;
pub mod network;
pub mod settings;
pub mod shortcuts;
pub mod transcription;
pub mod translation;
pub mod tray;
pub mod watch;

use std::sync::Arc;
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tokio::sync::Mutex as TokioMutex;

trait WindowActivation {
    fn unminimize(&self) -> Result<(), String>;
    fn show(&self) -> Result<(), String>;
    fn focus(&self) -> Result<(), String>;
}

impl<R: tauri::Runtime> WindowActivation for tauri::WebviewWindow<R> {
    fn unminimize(&self) -> Result<(), String> {
        tauri::WebviewWindow::unminimize(self).map_err(|error| error.to_string())
    }

    fn show(&self) -> Result<(), String> {
        tauri::WebviewWindow::show(self).map_err(|error| error.to_string())
    }

    fn focus(&self) -> Result<(), String> {
        tauri::WebviewWindow::set_focus(self).map_err(|error| error.to_string())
    }
}

fn activate_window(window: &impl WindowActivation) {
    if let Err(error) = window.unminimize() {
        tracing::warn!(%error, "failed to unminimize main window after second launch");
    }
    if let Err(error) = window.show() {
        tracing::warn!(%error, "failed to show main window after second launch");
    }
    if let Err(error) = window.focus() {
        tracing::warn!(%error, "failed to focus main window after second launch");
    }
}

/// The text of the dialog shown when the app cannot start.
fn startup_error_message(
    step: &str,
    error: &dyn std::fmt::Display,
    log_file: Option<&std::path::Path>,
) -> String {
    let log = match log_file {
        Some(file) => format!("Details are in the log file:\n{}", file.display()),
        None => "Details were printed to the terminal.".to_string(),
    };
    format!("WhisperDesk could not {step}.\n\n{error}\n\n{log}")
}

/// Setup cannot continue: log why, tell the user and quit. Returning the error
/// from setup instead makes Tauri panic, and release builds abort on a panic
/// without a word to the user.
fn exit_with_startup_error(app: &tauri::AppHandle, step: &str, error: &dyn std::fmt::Display) -> ! {
    let message = startup_error_message(step, error, logging::log_file().as_deref());
    tracing::error!(%error, "startup failed: could not {step}");
    eprintln!("{message}");
    // `process::exit` runs no destructors, so write the log out now.
    app.state::<logging::LogGuard>().close();
    // The windows exist already and would sit unresponsive behind the dialog.
    for window in app.webview_windows().values() {
        let _ = window.hide();
    }
    // The dialog API warns against blocking the main thread. It is safe for a
    // dialog without a parent window: Windows and macOS both run that on a
    // thread of its own, which needs nothing from this one.
    app.dialog()
        .message(message)
        .title("WhisperDesk could not start")
        .kind(MessageDialogKind::Error)
        .blocking_show();
    std::process::exit(1)
}

pub fn run() {
    // First, so that a panic anywhere is recorded, logging setup included.
    logging::install_panic_hook();
    // Initialize logging first
    let log_guard = logging::init();

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        // This must remain the first plugin: it prevents a second process from
        // owning independent recording/tray state before other plugins start.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tracing::info!("Second launch detected; activating the existing main window");
            if let Some(window) = app.get_webview_window("main") {
                activate_window(&window);
            } else {
                tracing::warn!("main window was unavailable after second launch");
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_deep_link::init())
        // Closed on the way out, so that buffered log lines are written.
        .manage(log_guard);

    // NSPanel support for the floating recorder (macOS-only crate).
    #[cfg(target_os = "macos")]
    {
        builder = builder.plugin(tauri_nspanel::init());
    }

    builder
        .setup(|app| {
            let app_handle = app.handle().clone();

            // A step that fails ends in `exit_with_startup_error`; none of
            // them may use `?` here.

            // Initialize database (wrapped in Arc for sharing across async tasks)
            let db = database::init(&app_handle).unwrap_or_else(|error| {
                let step = match app_handle.path().app_data_dir() {
                    Ok(folder) => format!("open its database in {}", folder.display()),
                    Err(_) => "open its database".to_string(),
                };
                exit_with_startup_error(&app_handle, &step, &error)
            });
            app.manage(Arc::new(db));

            // Initialize settings
            let settings = settings::AppSettings::load(&app_handle).unwrap_or_else(|error| {
                exit_with_startup_error(&app_handle, "load its settings", &error)
            });

            // Initialize NetworkGuard from network policy (must be before settings is managed)
            let network_guard = network::guard::NetworkGuard::new(settings.network_policy.clone())
                .unwrap_or_else(|error| {
                    exit_with_startup_error(&app_handle, "set up network access", &error)
                });
            app.manage(Arc::new(network_guard));

            app.manage(std::sync::Mutex::new(settings));

            // Initialize model manager with per-user models directory
            let models_dir = app_handle
                .path()
                .app_data_dir()
                .unwrap_or_else(|error| {
                    exit_with_startup_error(&app_handle, "find its models folder", &error)
                })
                .join("models");
            let model_manager = Arc::new(models::manager::ModelManager::new(models_dir));
            app.manage(Arc::clone(&model_manager));

            // Initialize transcription manager
            let transcription_manager =
                Arc::new(transcription::pipeline::TranscriptionManager::new());
            app.manage(Arc::clone(&transcription_manager));

            // Initialize undo manager
            let undo_manager = crate::database::undo::UndoManager::new();
            app.manage(undo_manager);

            // Initialize recording manager
            let recording_manager = Arc::new(audio::recording::RecordingManager::new());
            app.manage(Arc::clone(&recording_manager));

            // Initialize dictation manager
            let dictation_manager = Arc::new(dictation::DictationManager::new());
            app.manage(Arc::clone(&dictation_manager));

            // Initialize translation manager
            let translation_manager = Arc::new(transcription::translate::TranslationManager::new());
            app.manage(Arc::clone(&translation_manager));

            // Initialize offline (NLLB) translation engine manager
            let nllb_manager = Arc::new(translation::manager::TranslationEngineManager::new());
            app.manage(Arc::clone(&nllb_manager));

            // Initialize shortcut manager
            let shortcut_manager = Arc::new(shortcuts::ShortcutManager::new());
            app.manage(Arc::clone(&shortcut_manager));

            // Initialize watch folder manager
            let watch_manager = Arc::new(watch::WatchFolderManager::new());
            app.manage(Arc::clone(&watch_manager));

            // Initialize filler word config state
            app.manage(commands::import::FillerConfigState::default());

            // Initialize captions state
            app.manage(commands::captions::CaptionsState::default());

            // Initialize batch queue
            let db_ref = app.state::<Arc<database::Database>>();
            let batch_queue = Arc::new(batch::queue::BatchQueue::new(
                Arc::clone(&db_ref),
                Arc::clone(&model_manager),
            ));
            app.manage(Arc::clone(&batch_queue));

            // Initialize AI provider registry
            let provider_registry =
                Arc::new(TokioMutex::new(ai::provider::ProviderRegistry::new()));
            app.manage(Arc::clone(&provider_registry));

            // Start watching configured folders
            let watch_handle = app_handle.clone();
            let settings_ref = app.state::<std::sync::Mutex<settings::AppSettings>>();
            let watch_configs: Vec<settings::WatchFolderConfig> = settings_ref
                .lock()
                .map(|s| s.watch_folders.clone())
                .unwrap_or_default();
            let wm = Arc::clone(&watch_manager);
            tauri::async_runtime::spawn(async move {
                wm.init(watch_handle, &watch_configs).await;
            });

            // Register deep-link URL scheme handler
            let deep_link_handle = app_handle.clone();
            app.deep_link().on_open_url(move |event| {
                let urls = event.urls();
                for url in &urls {
                    shortcuts::intents::dispatch_deep_link(url.as_str(), &deep_link_handle);
                }
            });

            // Initialize macOS menu bar tray
            tray::setup_tray(app).unwrap_or_else(|error| {
                exit_with_startup_error(&app_handle, "create its tray icon", &error)
            });

            // Create + show the floating recorder widget on launch, honoring
            // the user's last-persisted visibility preference.
            commands::float::init_float_on_startup(&app_handle);

            tracing::info!("WhisperDesk initialized");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Hide instead of quit so the tray keeps working.
                // Quit goes through the tray "Quit" item or Cmd+Q on a focused window.
                if window.label() == "main" {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // Settings
            commands::settings::get_settings,
            commands::settings::update_settings,
            // Models
            commands::transcription::list_models,
            commands::transcription::is_metal_available,
            commands::transcription::get_platform_support,
            commands::transcription::download_model,
            commands::transcription::cancel_model_download,
            commands::transcription::delete_model,
            commands::transcription::set_default_model,
            // Transcription
            commands::transcription::transcribe_file,
            commands::transcription::cancel_transcription,
            commands::transcription::get_transcription_performance,
            // Transcripts
            commands::transcription::get_transcript,
            commands::transcription::list_transcripts,
            commands::transcription::update_segment,
            commands::transcription::allow_transcript_audio,
            // Library
            commands::library::list_folders,
            commands::library::create_folder,
            commands::library::rename_folder,
            commands::library::delete_folder,
            commands::library::move_to_folder,
            commands::library::list_tags,
            commands::library::create_tag,
            commands::library::delete_tag,
            commands::library::tag_transcript,
            commands::library::untag_transcript,
            commands::library::get_transcript_tags,
            commands::library::toggle_star,
            commands::library::trash_transcript,
            commands::library::restore_transcript,
            commands::library::list_trash,
            commands::library::permanently_delete_transcript,
            commands::library::purge_old_trash,
            commands::library::search_transcripts,
            commands::library::list_smart_folders,
            commands::library::create_smart_folder,
            commands::library::update_smart_folder,
            commands::library::delete_smart_folder,
            commands::library::query_smart_folder_transcripts,
            commands::library::merge_segments,
            commands::library::split_segment,
            commands::library::delete_segment,
            commands::library::undo,
            commands::library::redo,
            commands::library::can_undo,
            // Export
            commands::export::export_transcript,
            commands::export::export_to_file,
            commands::export::copy_transcript_text,
            commands::export::render_custom_template,
            commands::export::share_transcript,
            // Update
            commands::update::get_app_version,
            commands::update::check_for_update,
            commands::update::download_and_install_update,
            // Recording
            commands::recording::get_audio_devices,
            commands::recording::start_recording,
            commands::recording::stop_recording,
            commands::recording::pause_recording,
            commands::recording::resume_recording,
            commands::recording::get_recording_level,
            commands::recording::get_recording_status,
            commands::recording::is_system_audio_available,
            // Floating recorder
            commands::float::toggle_floating_recorder,
            commands::float::float_stop_recording,
            commands::float::float_ready,
            // Dictation
            commands::dictation::start_dictation,
            commands::dictation::stop_dictation,
            commands::dictation::get_dictation_status,
            commands::dictation::toggle_dictation,
            commands::dictation::list_dictation_history,
            commands::dictation::delete_dictation_history_entry,
            commands::dictation::clear_dictation_history,
            // Translation
            commands::translate::translate_text,
            commands::translate::set_translation_config,
            commands::translate::get_translation_config,
            commands::translate::get_supported_languages,
            // Offline translation (NLLB)
            commands::translation::list_translation_models,
            commands::translation::download_translation_model,
            commands::translation::delete_translation_model,
            commands::translation::translate_transcript,
            commands::translation::get_translation,
            // Shortcuts
            commands::shortcuts::register_shortcut,
            commands::shortcuts::unregister_shortcut,
            commands::shortcuts::list_shortcuts,
            commands::shortcuts::update_shortcut,
            commands::shortcuts::check_shortcut_conflict,
            // Watch folders
            commands::watch::add_watch_folder,
            commands::watch::remove_watch_folder,
            commands::watch::list_watch_folders,
            commands::watch::update_watch_folder_event_status,
            // Import
            commands::import::import_youtube,
            commands::import::check_ytdlp_status,
            commands::import::check_youtube_import_status,
            commands::import::remove_filler_words,
            commands::import::get_filler_config,
            commands::import::set_filler_config,
            // Batch
            commands::batch::create_batch_job,
            commands::batch::start_batch_job,
            commands::batch::pause_batch_job,
            commands::batch::resume_batch_job,
            commands::batch::cancel_batch_job,
            commands::batch::get_batch_job,
            commands::batch::list_batch_jobs,
            commands::batch::get_batch_job_items,
            commands::batch::export_batch_job,
            // Diarization
            commands::diarization::diarize_transcript,
            commands::diarization::get_diarization_providers,
            commands::diarization::update_speaker_label,
            // Captions
            commands::captions::start_captions,
            commands::captions::stop_captions,
            // AI
            commands::ai::list_ai_providers,
            commands::ai::run_ai_action,
            commands::ai::estimate_ai_cost,
            commands::ai::list_ai_templates,
            commands::ai::create_ai_template,
            commands::ai::update_ai_template,
            commands::ai::delete_ai_template,
            commands::ai::list_ollama_models,
            // Keychain
            commands::keychain::set_api_key,
            commands::keychain::check_api_key_set,
            commands::keychain::delete_api_key,
            // Cloud Transcription
            commands::cloud_transcription::list_cloud_providers,
            commands::cloud_transcription::transcribe_with_cloud,
            commands::cloud_transcription::estimate_cloud_cost,
            commands::cloud_transcription::refine_with_cloud,
            // Integrations
            commands::integrations::push_to_notion,
            commands::integrations::write_to_obsidian,
            commands::integrations::fire_webhook,
            commands::integrations::translate_with_deepl,
            commands::integrations::translate_transcript_deepl,
            commands::integrations::translate_segments_deepl,
            commands::integrations::translate_srt_deepl,
            // Tray
            commands::tray::set_tray_state,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| match event {
            // Setup has completed.
            tauri::RunEvent::Ready => audio::recording::recover_interrupted_recordings(app),
            // Tray quit and restarts raise both events. Quitting from the macOS
            // menu or with Cmd+Q raises only `Exit`.
            tauri::RunEvent::ExitRequested { .. } => {
                audio::recording::finalize_before_exit(app);
                import::youtube::kill_running_imports();
            }
            tauri::RunEvent::Exit => {
                audio::recording::finalize_before_exit(app);
                import::youtube::kill_running_imports();
                app.state::<logging::LogGuard>().close();
            }
            // The Dock icon was clicked. Visible windows do not matter: the
            // floating recorder may be the only one.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Some(window) = app.get_webview_window("main") {
                    activate_window(&window);
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::{activate_window, startup_error_message, WindowActivation};
    use std::cell::RefCell;

    struct RecordingWindow {
        actions: RefCell<Vec<&'static str>>,
        fail_unminimize: bool,
    }

    impl WindowActivation for RecordingWindow {
        fn unminimize(&self) -> Result<(), String> {
            self.actions.borrow_mut().push("unminimize");
            if self.fail_unminimize {
                Err("not minimized".into())
            } else {
                Ok(())
            }
        }

        fn show(&self) -> Result<(), String> {
            self.actions.borrow_mut().push("show");
            Ok(())
        }

        fn focus(&self) -> Result<(), String> {
            self.actions.borrow_mut().push("focus");
            Ok(())
        }
    }

    #[test]
    fn activation_runs_all_window_actions_in_order() {
        let window = RecordingWindow {
            actions: RefCell::new(Vec::new()),
            fail_unminimize: true,
        };

        activate_window(&window);

        assert_eq!(*window.actions.borrow(), ["unminimize", "show", "focus"]);
    }

    #[test]
    fn startup_error_message_says_what_failed_and_where_the_log_is() {
        let log = std::path::Path::new("logs").join("whisperdesk.log.2026-12-24");

        let message =
            startup_error_message("open its database", &"file is not a database", Some(&log));

        for part in [
            "open its database",
            "file is not a database",
            &log.display().to_string(),
        ] {
            assert!(message.contains(part), "{part} missing from: {message}");
        }
        let message = startup_error_message("open its database", &"disk error", None);
        assert!(message.contains("terminal"), "{message}");
    }

    #[test]
    fn floating_recorder_has_an_ipc_capability() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/floating-recorder.json"))
                .expect("floating recorder capability must be valid JSON");
        assert!(capability["windows"]
            .as_array()
            .expect("capability windows must be an array")
            .iter()
            .any(|window| window == "float"));
    }

    /// The names of the permissions a capability grants.
    fn permissions(capability: &serde_json::Value) -> Vec<&str> {
        capability["permissions"]
            .as_array()
            .expect("capability permissions must be an array")
            .iter()
            .map(|permission| {
                permission
                    .as_str()
                    .or_else(|| permission["identifier"].as_str())
                    .expect("a permission is a name or has an identifier")
            })
            .collect()
    }

    #[test]
    fn both_windows_may_start_dragging() {
        // Without this permission `data-tauri-drag-region` does nothing.
        for (window, json) in [
            ("main", include_str!("../capabilities/default.json")),
            (
                "float",
                include_str!("../capabilities/floating-recorder.json"),
            ),
        ] {
            let capability: serde_json::Value =
                serde_json::from_str(json).expect("a capability must be valid JSON");
            let windows = capability["windows"].as_array().expect("an array");
            assert!(windows.iter().any(|label| label == window), "{window}");
            assert!(
                permissions(&capability).contains(&"core:window:allow-start-dragging"),
                "the {window} window cannot be dragged"
            );
        }
    }

    #[test]
    fn webview_cannot_download_or_install_updates_itself() {
        // The plugin's own commands would get round `download_and_install_update`,
        // which refuses to install during a recording and saves it first.
        let mut updater = Vec::new();
        for json in [
            include_str!("../capabilities/default.json"),
            include_str!("../capabilities/floating-recorder.json"),
        ] {
            let capability: serde_json::Value =
                serde_json::from_str(json).expect("a capability must be valid JSON");
            let granted = permissions(&capability).into_iter();
            updater.extend(
                granted
                    .filter(|permission| permission.starts_with("updater:"))
                    .map(str::to_string),
            );
        }
        assert_eq!(updater, ["updater:allow-check"]);
    }
}
