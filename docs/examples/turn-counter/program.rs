//! A server-wide count of settlements since the most recent reset or gap.
#![no_std]

use core::{arch::wasm32::unreachable, fmt::Write, panic::PanicInfo, ptr, slice, str};

#[panic_handler]
fn panic(_: &PanicInfo<'_>) -> ! {
    unreachable()
}

const CAPACITY: usize = 24 * 1024;
static mut BUFFER: [u8; CAPACITY] = [0; CAPACITY];

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> usize {
    assert!(len <= CAPACITY);
    ptr::addr_of_mut!(BUFFER) as usize
}

// Both fields used here have a closed alphabet. The host supplies compact
// JSON, and the only state this example ever writes is an ASCII decimal.
// Use a JSON parser for free-form text or an extensible state format.
fn step(request: &str) -> u64 {
    let field = |prefix: &str| {
        request
            .split_once(prefix)
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap()
    };
    match field("\"type\":\"") {
        "initialize" | "command" | "gap" => 0,
        event => {
            let count = field("\"state\":\"").parse::<u64>().unwrap();
            match event {
                "turn.settled" => count.saturating_add(1),
                "migrate" => count,
                _ => unreachable(),
            }
        }
    }
}

struct Output<'a> {
    data: &'a mut [u8],
    len: usize,
}

impl Write for Output<'_> {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        self.data[self.len..self.len + s.len()].copy_from_slice(s.as_bytes());
        self.len += s.len();
        Ok(())
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn reduce(address: usize, len: usize) -> u64 {
    assert_eq!(address, alloc(len));
    // One synchronous reduce call owns this instance. Reuse its input buffer
    // only after reading the count. No borrowed data crosses the ABI.
    let data = unsafe { slice::from_raw_parts_mut(ptr::addr_of_mut!(BUFFER).cast(), CAPACITY) };
    let count = step(str::from_utf8(&data[..len]).unwrap());
    let mut out = Output { data, len: 0 };
    write!(
        out,
        r#"{{"state":"{count}","view":[{{"type":"heading","text":"Settlements since reset"}},{{"type":"text","text":"{count}"}}]}}"#
    )
    .unwrap();
    ((address as u64) << 32) | out.len as u64
}
