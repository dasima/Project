package main

import (
	"errors"
	"syscall"
	"unsafe"
)

func openBrowser(url string) error {
	command, _ := syscall.UTF16PtrFromString("open")
	target, _ := syscall.UTF16PtrFromString(url)
	shellExecute := syscall.NewLazyDLL("shell32.dll").NewProc("ShellExecuteW")
	result, _, _ := shellExecute.Call(0, uintptr(unsafe.Pointer(command)), uintptr(unsafe.Pointer(target)), 0, 0, 1)
	if result <= 32 {
		return errors.New("无法自动打开浏览器，请在浏览器中访问 " + url)
	}
	return nil
}

func showError(message string) {
	title, _ := syscall.UTF16PtrFromString("剧查查")
	text, _ := syscall.UTF16PtrFromString(message)
	box := syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")
	box.Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), 0x10)
}
