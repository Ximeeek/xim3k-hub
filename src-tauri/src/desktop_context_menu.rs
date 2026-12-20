use webview2_com::{
    take_pwstr, ContextMenuRequestedEventHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2_11,
};
use windows_core::Interface;

/// Retain native editing and clipboard commands in both the Hub and embedded Agents.
pub fn configure(webview: tauri::webview::PlatformWebview) -> windows_core::Result<()> {
    // Tauri invokes this on the WebView's UI thread.
    unsafe {
        let core: ICoreWebView2_11 = webview.controller().CoreWebView2()?.cast()?;
        core.add_ContextMenuRequested(
            &ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let items = args.MenuItems()?;
                let mut count = 0;
                items.Count(&mut count)?;
                let mut remaining = 0;
                for index in (0..count).rev() {
                    let item = items.GetValueAtIndex(index)?;
                    let mut name = windows_core::PWSTR::null();
                    item.Name(&mut name)?;
                    if matches!(
                        take_pwstr(name).as_str(),
                        "undo"
                            | "redo"
                            | "cut"
                            | "copy"
                            | "paste"
                            | "pasteAndMatchStyle"
                            | "selectAll"
                    ) {
                        remaining += 1;
                    } else {
                        items.RemoveValueAtIndex(index)?;
                    }
                }
                if remaining == 0 {
                    args.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut 0,
        )
    }
}
