#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = xim3k_hub_core::run_cli() {
        std::process::exit(code);
    }
    xim3k_hub_core::run();
}
