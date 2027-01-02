use serde::Deserialize;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Notice {
    Approval,
    Input,
    Done,
    Budget,
    Paused,
    Unconfirmed,
    Loop,
    Reset,
    Error,
    Test,
    ProviderUpdate,
}

#[tauri::command]
pub fn agent_notify(
    app: tauri::AppHandle,
    kind: Notice,
    session_id: String,
    ticket: Option<String>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        if !session_id.is_empty() && uuid::Uuid::parse_str(&session_id).is_err() {
            return Err("Unknown chat".into());
        }
        let ticket = if matches!(kind, Notice::Approval | Notice::Input) {
            let id = ticket.ok_or("Missing request")?;
            uuid::Uuid::parse_str(&id).map_err(|_| "Invalid request")?;
            Some(id)
        } else if matches!(kind, Notice::ProviderUpdate) {
            let kind = ticket.ok_or("Missing provider")?;
            if kind.len() > 32 || !kind.bytes().all(|c| c.is_ascii_lowercase()) {
                return Err("Invalid provider".into());
            }
            Some(kind)
        } else {
            None
        };
        show(app, kind, session_id, ticket)
            .map_err(|_| "Windows notifications are unavailable or disabled.".into())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, kind, session_id, ticket);
        Err("Windows only".into())
    }
}

#[cfg(windows)]
fn show(
    app: tauri::AppHandle,
    kind: Notice,
    sid: String,
    ticket: Option<String>,
) -> windows_core::Result<()> {
    use std::{collections::VecDeque, sync::Mutex};
    use tauri::{Emitter, Manager};
    use windows::{
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager},
    };
    use windows_core::HSTRING;
    static ACTIVE: Mutex<VecDeque<ToastNotification>> = Mutex::new(VecDeque::new());
    let message = match kind {
        Notice::Approval => "A chat needs approval.",
        Notice::Input => "A chat needs your input.",
        Notice::Budget => "An agent is nearing its budget.",
        Notice::Paused => "The provider confirmed an interruption.",
        Notice::Unconfirmed => "An agent stop could not be confirmed.",
        Notice::Loop => "An agent repeated a failing tool sequence.",
        Notice::Reset => "A quota window changed. Review the active budget.",
        Notice::Done => "An agent finished working.",
        Notice::Error => "An agent stopped with an error.",
        Notice::ProviderUpdate => "A provider update is available. Click to review.",
        Notice::Test => "Test notification. Click to return to Hub.",
    };
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(format!(r#"<toast><visual><binding template="ToastGeneric"><text>xim3k hub</text><text>{message}</text></binding></visual></toast>"#)))?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
        app.config().identifier.as_str(),
    ))?;
    if notifier.Setting()? != NotificationSetting::Enabled {
        return Err(windows_core::Error::from_hresult(windows_core::HRESULT(
            -2147467259,
        )));
    }
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    toast.Activated(&TypedEventHandler::new(move |_, _| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            if matches!(kind, Notice::ProviderUpdate) {
                let _ = window.emit("provider-update-activated", &ticket);
            } else if !sid.is_empty() {
                let _ = window.emit(
                    "agent-activated",
                    serde_json::json!({"sessionId":sid,"ticket":ticket}),
                );
            }
        }
        Ok(())
    }))?;
    notifier.Show(&toast)?;
    let mut list = ACTIVE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if list.len() >= 32 {
        list.pop_front();
    }
    list.push_back(toast);
    Ok(())
}
