use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Serialize, Deserialize)]
struct Envelope {
    format: String,
    ciphertext: String,
}

pub fn encode(env: &BTreeMap<String, String>) -> Result<Vec<u8>, String> {
    let bytes = serde_json::to_vec(env).map_err(|e| e.to_string())?;
    if bytes.len() > 256 * 1024 {
        return Err("MCP environment settings exceed the 256 KiB size limit.".into());
    }
    #[cfg(windows)]
    {
        serde_json::to_vec_pretty(&Envelope {
            format: "windows-dpapi-v1".into(),
            ciphertext: STANDARD.encode(protect(&bytes, true)?),
        })
        .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        Ok(bytes)
    }
}
pub fn decode(bytes: &[u8]) -> Result<BTreeMap<String, String>, String> {
    if let Ok(envelope) = serde_json::from_slice::<Envelope>(bytes) {
        if envelope.format != "windows-dpapi-v1" {
            return Err("Unknown environment encryption format.".into());
        }
        #[cfg(windows)]
        {
            let cipher = STANDARD
                .decode(envelope.ciphertext)
                .map_err(|_| "Damaged encrypted MCP configuration.")?;
            let plain = protect(&cipher, false)?;
            return serde_json::from_slice(&plain)
                .map_err(|_| "Damaged MCP environment settings.".into());
        }
        #[cfg(not(windows))]
        {
            return Err(
                "This configuration was encrypted for its original Windows account.".into(),
            );
        }
    }
    serde_json::from_slice(bytes)
        .map_err(|_| "Saved MCP environment configuration is damaged.".into())
}
#[cfg(windows)]
pub(crate) fn protect(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    unsafe {
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes
                .len()
                .try_into()
                .map_err(|_| "Data exceeds the Windows encryption size limit.")?,
            pbData: bytes.as_ptr() as *mut u8,
        };
        let mut output: CRYPT_INTEGER_BLOB = std::mem::zeroed();
        let success = if encrypt {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if success == 0 {
            return Err(format!(
                "Windows could not {} private data for this account.",
                if encrypt { "encrypt" } else { "decrypt" }
            ));
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData as *mut _);
        Ok(result)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn configuration_roundtrip() {
        let env = BTreeMap::from([("REDDIT_ACCESS_TOKEN".into(), "test-secret-value".into())]);
        let encoded = encode(&env).unwrap();
        assert_eq!(decode(&encoded).unwrap(), env);
        #[cfg(windows)]
        assert!(!String::from_utf8_lossy(&encoded).contains("test-secret-value"));
    }
}
