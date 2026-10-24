use super::{Cow, Error, ScalarResolution, State};
use std::fmt::Write;

#[cfg(target_os = "wasi")]
#[link(wasm_import_module = "wasi_snapshot_preview1")]
unsafe extern "C" {
    fn random_get(buffer: *mut u8, length: usize) -> u16;
}

#[cfg(not(target_os = "wasi"))]
unsafe extern "C" {
    fn getentropy(buffer: *mut u8, length: usize) -> i32;
}

fn entropy() -> Result<u32, Error> {
    let mut bytes = [0u8; 4];
    #[cfg(target_os = "wasi")]
    let status = unsafe { random_get(bytes.as_mut_ptr(), bytes.len()) };
    #[cfg(not(target_os = "wasi"))]
    let status = unsafe { getentropy(bytes.as_mut_ptr(), bytes.len()) };
    if status != 0 {
        return Err(2.into());
    }
    Ok(u32::from_ne_bytes(bytes))
}

pub(super) fn sample() -> Result<String, Error> {
    let value = entropy()?;
    let mut result = String::with_capacity(State::DYNAMIC_PARAMETER_BYTES);
    write!(&mut result, "{value}").expect("writing to String cannot fail");
    Ok(result)
}

impl State {
    pub(crate) fn srandom_parameter(&self, name: &str) -> bool {
        if !self.srandom_special {
            return false;
        }
        if !matches!(
            self.resolve_scalar_target(name),
            ScalarResolution::Target("SRANDOM")
        ) {
            return false;
        }
        !self
            .locals
            .iter()
            .any(|scope| scope.contains_key("SRANDOM"))
    }

    pub(super) fn suspend_srandom(&mut self, name: &str) -> bool {
        if !self.srandom_parameter(name) {
            return false;
        }
        self.srandom_special = false;
        true
    }

    /// The caller admits DYNAMIC_PARAMETER_BYTES before any dynamic formatting.
    /// Entropy errors propagate; no substitute or collision filtering is used.
    pub(crate) fn read_parameter(&self, name: &str) -> Result<Cow<'_, str>, Error> {
        if self.srandom_parameter(name) {
            return sample().map(Cow::Owned);
        }
        Ok(self.parameter(name))
    }
}
