#[cfg(windows)]
use tauri::WebviewWindow;

const ICON_RESOURCE_IDS: [u16; 2] = [32512, 1];
const FALLBACK_BIG_SIZE: i32 = 32;
const FALLBACK_SMALL_SIZE: i32 = 16;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AppliedIcons {
    pub big: bool,
    pub small: bool,
}

fn normalize_metric(value: i32, fallback: i32) -> i32 {
    if value > 0 {
        value
    } else {
        fallback
    }
}

fn load_first_icon<F>(width: i32, height: i32, mut loader: F) -> Option<isize>
where
    F: FnMut(u16, i32, i32) -> isize,
{
    for id in ICON_RESOURCE_IDS {
        let handle = loader(id, width, height);
        if handle != 0 {
            return Some(handle);
        }
    }
    None
}

fn apply_icons_with<L, S>(
    big_size: (i32, i32),
    small_size: (i32, i32),
    mut loader: L,
    mut setter: S,
) -> AppliedIcons
where
    L: FnMut(u16, i32, i32) -> isize,
    S: FnMut(bool, isize),
{
    let big_w = normalize_metric(big_size.0, FALLBACK_BIG_SIZE);
    let big_h = normalize_metric(big_size.1, FALLBACK_BIG_SIZE);
    let small_w = normalize_metric(small_size.0, FALLBACK_SMALL_SIZE);
    let small_h = normalize_metric(small_size.1, FALLBACK_SMALL_SIZE);

    let big = match load_first_icon(big_w, big_h, &mut loader) {
        Some(handle) => {
            setter(true, handle);
            true
        }
        None => false,
    };
    let small = match load_first_icon(small_w, small_h, &mut loader) {
        Some(handle) => {
            setter(false, handle);
            true
        }
        None => false,
    };
    AppliedIcons { big, small }
}

#[cfg(windows)]
pub fn apply_window_icon(window: &WebviewWindow) -> AppliedIcons {
    use std::ffi::c_void;
    use std::ptr;

    const IMAGE_ICON: u32 = 1;
    const LR_SHARED: u32 = 0x8000;
    const SM_CXICON: i32 = 11;
    const SM_CYICON: i32 = 12;
    const SM_CXSMICON: i32 = 49;
    const SM_CYSMICON: i32 = 50;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: usize = 0;
    const ICON_BIG: usize = 1;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(module_name: *const u16) -> *mut c_void;
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetSystemMetrics(index: i32) -> i32;
        fn LoadImageW(
            instance: *mut c_void,
            name: *const u16,
            image_type: u32,
            cx: i32,
            cy: i32,
            load_flags: u32,
        ) -> *mut c_void;
        fn SendMessageW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> isize;
    }

    let Ok(hwnd) = window.hwnd() else {
        return AppliedIcons {
            big: false,
            small: false,
        };
    };
    let hwnd_ptr = hwnd.0 as isize as *mut c_void;
    if hwnd_ptr.is_null() {
        return AppliedIcons {
            big: false,
            small: false,
        };
    }

    // SAFETY: Null queries the current executable module handle; GetSystemMetrics takes integer constants.
    let instance = unsafe { GetModuleHandleW(ptr::null()) };
    if instance.is_null() {
        return AppliedIcons {
            big: false,
            small: false,
        };
    }

    let big_size = unsafe { (GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON)) };
    let small_size = unsafe { (GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON)) };

    apply_icons_with(
        big_size,
        small_size,
        |id, width, height| {
            // SAFETY: Integer resource IDs via MAKEINTRESOURCEW with LR_SHARED do not require DestroyIcon.
            let handle = unsafe {
                LoadImageW(
                    instance,
                    id as usize as *const u16,
                    IMAGE_ICON,
                    width,
                    height,
                    LR_SHARED,
                )
            };
            handle as isize
        },
        |is_big, handle| {
            let kind = if is_big { ICON_BIG } else { ICON_SMALL };
            // SAFETY: Valid HWND and shared HICON from LoadImageW(LR_SHARED).
            unsafe {
                SendMessageW(hwnd_ptr, WM_SETICON, kind, handle);
            }
        },
    )
}

#[cfg(not(windows))]
pub fn apply_window_icon<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) -> AppliedIcons {
    AppliedIcons {
        big: false,
        small: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metric_normalization_falls_back_on_non_positive_values() {
        assert_eq!(normalize_metric(48, 32), 48);
        assert_eq!(normalize_metric(0, 32), 32);
        assert_eq!(normalize_metric(-4, 16), 16);
    }

    #[test]
    fn resource_lookup_prefers_tauri_default_id_and_falls_back_to_one() {
        let mut tried = Vec::new();
        let hit = load_first_icon(32, 32, |id, w, h| {
            tried.push((id, w, h));
            if id == 1 {
                0x200
            } else {
                0
            }
        });
        assert_eq!(hit, Some(0x200));
        assert_eq!(tried, vec![(32512, 32, 32), (1, 32, 32)]);
    }

    #[test]
    fn apply_icons_sets_both_big_and_small_handles_with_normalized_metrics() {
        let mut calls = Vec::new();
        let applied = apply_icons_with(
            (0, 48),
            (16, -1),
            |id, w, h| {
                if id == 32512 {
                    ((w as isize) << 16) | (h as isize)
                } else {
                    0
                }
            },
            |is_big, handle| calls.push((is_big, handle)),
        );
        assert_eq!(
            applied,
            AppliedIcons {
                big: true,
                small: true
            }
        );
        assert_eq!(
            calls,
            vec![(true, (32 << 16) | 48), (false, (16 << 16) | 16)]
        );
    }
}
