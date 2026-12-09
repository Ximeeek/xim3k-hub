fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().plugin(
        "agent-checkpoints",
        tauri_build::InlinedPlugin::new().commands(&["list", "diff", "revert"]),
    ))
    .expect("could not build Tauri context");
}
