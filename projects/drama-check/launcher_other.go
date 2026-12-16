//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
)

func openBrowser(url string) error {
	command := "xdg-open"
	if runtime.GOOS == "darwin" {
		command = "open"
	}
	if err := exec.Command(command, url).Run(); err != nil {
		return fmt.Errorf("无法自动打开浏览器，请在浏览器中访问 %s", url)
	}
	return nil
}

func showError(message string) { fmt.Fprintln(os.Stderr, message) }
