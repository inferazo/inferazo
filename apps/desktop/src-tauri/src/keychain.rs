//! Secrets in the OS keychain (macOS Keychain, Windows Credential Manager, Secret Service on Linux): each server's
//! custom headers and its Inferazo Connect device token. Never written to the plain config file.

use std::collections::HashMap;
use std::sync::Mutex;

pub const SERVICE: &str = "com.inferazo.desktop";

pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}

/// The real keychain.
pub struct OsKeychain;

impl SecretStore for OsKeychain {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        let e = keyring::Entry::new(SERVICE, key).map_err(|e| e.to_string())?;
        match e.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        keyring::Entry::new(SERVICE, key)
            .and_then(|e| e.set_password(value))
            .map_err(|e| format!("Could not save to the keychain: {e}"))
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        let e = keyring::Entry::new(SERVICE, key).map_err(|e| e.to_string())?;
        match e.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// For tests (and a fallback nobody should need): kept in memory only.
#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, String>>);

impl SecretStore for MemoryStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

pub fn headers_key(server_id: &str) -> String {
    format!("{server_id}/headers")
}
pub fn device_key(server_id: &str) -> String {
    format!("{server_id}/connect-device")
}

/// The saved device (what pairing answered): id, name, token.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct Device {
    pub device: String,
    pub name: String,
    pub token: String,
}

pub fn save_headers(s: &dyn SecretStore, server_id: &str, headers: &[(String, String)]) -> Result<(), String> {
    if headers.is_empty() {
        return s.delete(&headers_key(server_id));
    }
    s.set(&headers_key(server_id), &serde_json::to_string(headers).unwrap())
}

pub fn load_headers(s: &dyn SecretStore, server_id: &str) -> Vec<(String, String)> {
    s.get(&headers_key(server_id))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

pub fn save_device(s: &dyn SecretStore, server_id: &str, d: &Device) -> Result<(), String> {
    s.set(&device_key(server_id), &serde_json::to_string(d).unwrap())
}

pub fn load_device(s: &dyn SecretStore, server_id: &str) -> Option<Device> {
    s.get(&device_key(server_id)).ok().flatten().and_then(|v| serde_json::from_str(&v).ok())
}

/// Forget Server: every secret of that server goes.
pub fn forget_server(s: &dyn SecretStore, server_id: &str) -> Result<(), String> {
    s.delete(&headers_key(server_id))?;
    s.delete(&device_key(server_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_and_device_round_trip_and_forget() {
        let m = MemoryStore::default();
        let h = vec![("CF-Access-Client-Id".to_string(), "id".to_string())];
        save_headers(&m, "s1", &h).unwrap();
        assert_eq!(load_headers(&m, "s1"), h);
        assert!(load_headers(&m, "s2").is_empty());
        let d = Device { device: "d1".into(), name: "Mac".into(), token: "izd1.x.y".into() };
        save_device(&m, "s1", &d).unwrap();
        assert_eq!(load_device(&m, "s1"), Some(d));
        // Saving no headers removes the entry.
        save_headers(&m, "s1", &[]).unwrap();
        assert!(m.get(&headers_key("s1")).unwrap().is_none());
        forget_server(&m, "s1").unwrap();
        assert!(load_device(&m, "s1").is_none());
    }
}
