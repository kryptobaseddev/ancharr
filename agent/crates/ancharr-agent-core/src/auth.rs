//! Bearer-token auth. The 256-bit token is generated on first run and returned once so the
//! caller can show it; only its Argon2id PHC hash is stored (`<data_dir>/token.argon2`, 0600).
//! Every check, including a missing or malformed header, runs the same Argon2id derivation and
//! a constant-time comparison, so timing does not reveal why a request was refused.
use std::fs::{DirBuilder, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use argon2::password_hash::{PasswordHash, PasswordHasher, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;

pub const TOKEN_FILE: &str = "token.argon2";
/// One-time handoff file for a newly generated token (0600, in the 0700 data dir). The platform
/// bridge shows it to the admin in its own UI and deletes it; the agent never prints the token.
pub const TOKEN_HANDOFF_FILE: &str = "token.once";

/// Store a newly generated token for one-time pickup. Never overwrites an existing handoff file.
pub fn write_token_handoff(data_dir: &Path, token: &str) -> Result<std::path::PathBuf, AuthError> {
    let path = data_dir.join(TOKEN_HANDOFF_FILE);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    file.write_all(token.as_bytes())?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(path)
}
const TOKEN_BYTES: usize = 32;
/// Argon2 is memory-hard; bound how many derivations run at once.
const MAX_CONCURRENT_CHECKS: usize = 2;

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("token store: {0}")]
    Io(#[from] std::io::Error),
    #[error("operating system random source failed")]
    Random,
    #[error("argon2: {0}")]
    Hash(String),
    #[error("stored token hash is not a valid Argon2id PHC string: {0}")]
    InvalidHash(String),
}

/// A fresh 256-bit token from the OS CSPRNG, hex encoded (64 characters).
pub fn generate_token() -> Result<String, AuthError> {
    let mut bytes = [0u8; TOKEN_BYTES];
    getrandom::fill(&mut bytes).map_err(|_| AuthError::Random)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Argon2id PHC string for `token` with a random 128-bit salt.
pub fn hash_token(token: &str, params: Params) -> Result<String, AuthError> {
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|_| AuthError::Random)?;
    let salt = SaltString::encode_b64(&salt).map_err(|e| AuthError::Hash(e.to_string()))?;
    let hash = Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password(token.as_bytes(), &salt)
        .map_err(|e| AuthError::Hash(e.to_string()))?;
    Ok(hash.to_string())
}

pub struct TokenVerifier {
    params: Params,
    salt: Vec<u8>,
    expected: Vec<u8>,
    permits: Semaphore,
    attempts: AtomicU64,
}

impl std::fmt::Debug for TokenVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TokenVerifier { .. }")
    }
}

impl TokenVerifier {
    pub fn from_phc(phc: &str) -> Result<Self, AuthError> {
        let invalid = |m: &str| AuthError::InvalidHash(m.to_owned());
        let parsed =
            PasswordHash::new(phc.trim()).map_err(|e| AuthError::InvalidHash(e.to_string()))?;
        if parsed.algorithm.as_str() != "argon2id" {
            return Err(invalid("algorithm is not argon2id"));
        }
        if parsed.version.is_some_and(|v| v != 0x13) {
            return Err(invalid("unsupported argon2 version"));
        }
        let params =
            Params::try_from(&parsed).map_err(|e| AuthError::InvalidHash(e.to_string()))?;
        let salt = parsed.salt.ok_or_else(|| invalid("missing salt"))?;
        let mut buf = [0u8; 64];
        let salt = salt
            .decode_b64(&mut buf)
            .map_err(|e| AuthError::InvalidHash(e.to_string()))?
            .to_vec();
        let expected = parsed
            .hash
            .ok_or_else(|| invalid("missing hash"))?
            .as_bytes()
            .to_vec();
        Ok(Self {
            params,
            salt,
            expected,
            permits: Semaphore::new(MAX_CONCURRENT_CHECKS),
            attempts: AtomicU64::new(0),
        })
    }

    /// Derive and compare in constant time. Always runs the full derivation.
    pub fn verify(&self, presented: &[u8]) -> bool {
        self.attempts.fetch_add(1, Ordering::Relaxed);
        let mut out = vec![0u8; self.expected.len()];
        let derived = Argon2::new(Algorithm::Argon2id, Version::V0x13, self.params.clone())
            .hash_password_into(presented, &self.salt, &mut out)
            .is_ok();
        let equal: bool = out.ct_eq(&self.expected).into();
        derived & equal
    }

    /// Async check off the runtime threads. `None` (no or malformed header) takes the same path.
    pub async fn check(self: &Arc<Self>, presented: Option<String>) -> bool {
        let Ok(_permit) = self.permits.acquire().await else {
            return false;
        };
        let me = Arc::clone(self);
        let presented = presented.unwrap_or_default();
        tokio::task::spawn_blocking(move || me.verify(presented.as_bytes()))
            .await
            .unwrap_or(false)
    }

    /// How many derivations ran; lets tests prove every request takes the hashing path.
    pub fn attempts(&self) -> u64 {
        self.attempts.load(Ordering::Relaxed)
    }
}

/// Load the stored hash, or on first run create a token, store its hash and return the token
/// (the only time it exists in plain text). Production parameters: Argon2 defaults (Argon2id).
pub fn load_or_init(data_dir: &Path) -> Result<(TokenVerifier, Option<String>), AuthError> {
    load_or_init_with(data_dir, Params::default())
}

pub fn load_or_init_with(
    data_dir: &Path,
    params: Params,
) -> Result<(TokenVerifier, Option<String>), AuthError> {
    let path = data_dir.join(TOKEN_FILE);
    if path.exists() {
        return Ok((
            TokenVerifier::from_phc(&std::fs::read_to_string(&path)?)?,
            None,
        ));
    }
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(data_dir)?;
    let token = generate_token()?;
    let phc = hash_token(&token, params)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    file.write_all(phc.as_bytes())?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok((TokenVerifier::from_phc(&phc)?, Some(token)))
}
