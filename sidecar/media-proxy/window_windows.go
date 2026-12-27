//go:build windows

package main

import (
	"sync"
	"syscall"
	"unsafe"
)

const (
	gwlStyle        = ^uintptr(15) // -16
	gwlExStyle      = ^uintptr(19) // -20
	gwlpHwndParent  = ^uintptr(7)  // -8
	wsCaption       = 0x00C00000
	wsThickFrame    = 0x00040000
	wsMinimizeBox   = 0x00020000
	wsMaximizeBox   = 0x00010000
	wsSysMenu       = 0x00080000
	wsPopup         = 0x80000000
	wsExAppWindow   = 0x00040000
	wsExToolWindow  = 0x00000080
	swpNoActivate   = 0x0010
	swpShowWindow   = 0x0040
	swpHideWindow   = 0x0080
	swpFrameChanged = 0x0020
	swpNoMove       = 0x0002
	swpNoSize       = 0x0001
	swpNoZOrder     = 0x0004
)

var (
	user32                        = syscall.NewLazyDLL("user32.dll")
	procSetProcessDpiAwarenessCtx = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware        = user32.NewProc("SetProcessDPIAware")
	procEnumWindows               = user32.NewProc("EnumWindows")
	procGetWindowThreadPID        = user32.NewProc("GetWindowThreadProcessId")
	procIsWindow                  = user32.NewProc("IsWindow")
	procGetWindowLongPtrW         = user32.NewProc("GetWindowLongPtrW")
	procSetWindowLongPtrW         = user32.NewProc("SetWindowLongPtrW")
	procSetWindowPos              = user32.NewProc("SetWindowPos")
	procGetClassNameW             = user32.NewProc("GetClassNameW")
	procEnableWindow              = user32.NewProc("EnableWindow")
)

func init() {
	// Electron passes physical screen pixels from screen.dipToScreenRect; opt into
	// Per-Monitor V2 DPI awareness so Win32 SetWindowPos never double-scales them.
	if err := procSetProcessDpiAwarenessCtx.Find(); err == nil {
		// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
		procSetProcessDpiAwarenessCtx.Call(^uintptr(3))
	} else if err := procSetProcessDPIAware.Find(); err == nil {
		procSetProcessDPIAware.Call()
	}
}

// NewCallback reserves a permanent slot. EnumWindows runs synchronously, so
// serialize searches and reuse a single callback even across long sessions.
var windowSearch struct {
	sync.Mutex
	found uintptr
}

var enumMpvWindow = syscall.NewCallback(func(hwnd, pid uintptr) uintptr {
	if !isMpvWindow(hwnd, uint32(pid)) {
		return 1
	}
	windowSearch.found = hwnd
	return 0
})

func isMpvWindow(hwnd uintptr, pid uint32) bool {
	if hwnd == 0 || pid == 0 {
		return false
	}
	var winPID uint32
	procGetWindowThreadPID.Call(hwnd, uintptr(unsafe.Pointer(&winPID)))
	if winPID != pid {
		return false
	}
	var buf [64]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return syscall.UTF16ToString(buf[:n]) == "mpv"
}

func findProcessWindow(pid uint32) uintptr {
	if pid == 0 {
		return 0
	}
	windowSearch.Lock()
	defer windowSearch.Unlock()
	windowSearch.found = 0
	procEnumWindows.Call(enumMpvWindow, uintptr(pid))
	return windowSearch.found
}

func isValidWindow(hwnd uintptr) bool {
	if hwnd == 0 {
		return false
	}
	r, _, _ := procIsWindow.Call(hwnd)
	return r != 0
}

func syncOverlayWindow(ownerHwnd uintptr, childPID uint32, childHwnd uintptr, x, y, w, h int32, visible bool) (uintptr, bool) {
	if !isValidWindow(ownerHwnd) {
		return 0, false
	}
	if !isMpvWindow(childHwnd, childPID) {
		childHwnd = findProcessWindow(childPID)
	}
	if !isValidWindow(childHwnd) {
		return 0, false
	}
	// Strip decorations/taskbar presence and pair z-order with owner window.
	style, _, _ := procGetWindowLongPtrW.Call(childHwnd, gwlStyle)
	nextStyle := (style &^ (wsCaption | wsThickFrame | wsMinimizeBox | wsMaximizeBox | wsSysMenu)) | wsPopup
	if nextStyle != style {
		procSetWindowLongPtrW.Call(childHwnd, gwlStyle, nextStyle)
	}
	exStyle, _, _ := procGetWindowLongPtrW.Call(childHwnd, gwlExStyle)
	nextEx := (exStyle &^ wsExAppWindow) | wsExToolWindow
	if nextEx != exStyle {
		procSetWindowLongPtrW.Call(childHwnd, gwlExStyle, nextEx)
	}
	// Never set GWLP_HWNDPARENT on childHwnd to ownerHwnd: on Windows an owned
	// window is forced ABOVE its owner, which covers the transparent HUD.
	// Clear any prior owner link, hide from taskbar via WS_EX_TOOLWINDOW, and
	// place childHwnd immediately below ownerHwnd via SetWindowPos.
	ownerNow, _, _ := procGetWindowLongPtrW.Call(childHwnd, gwlpHwndParent)
	if ownerNow != 0 {
		procSetWindowLongPtrW.Call(childHwnd, gwlpHwndParent, 0)
	}
	// Disable direct clicks on the video HWND so all mouse input stays on Electron HUD.
	procEnableWindow.Call(childHwnd, 0)

	if !visible || w <= 0 || h <= 0 {
		procSetWindowPos.Call(childHwnd, ownerHwnd, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate|swpHideWindow)
		return childHwnd, true
	}
	flags := uintptr(swpNoActivate | swpShowWindow)
	if nextStyle != style || nextEx != exStyle {
		flags |= swpFrameChanged
	}
	ok, _, _ := procSetWindowPos.Call(childHwnd, ownerHwnd, uintptr(x), uintptr(y), uintptr(w), uintptr(h), flags)
	if ok == 0 {
		return 0, false
	}
	return childHwnd, true
}
