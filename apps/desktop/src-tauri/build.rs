fn main() {
    // Every command is declared, so each needs a permission: the local pages get all of them
    // (capabilities/local.json); the server's own pages get only the bridge (added at run time for the chosen
    // server, lib.rs SERVER_BRIDGE).
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "app_state",
            "check_server",
            "add_server",
            "add_server_from_link",
            "select_server",
            "forget_server",
            "set_this_computer",
            "set_open_at_login",
            "local_detect",
            "local_start",
            "approval_list",
            "approval_decide",
            "connect_retry",
            "open_docs",
            "check_updates",
            "desktop_info",
            "desktop_pair",
            "desktop_status",
            "open_desktop_settings",
            "open_in_browser",
        ])),
    )
    .expect("tauri build");
}
