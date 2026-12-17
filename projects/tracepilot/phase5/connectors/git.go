package connectors

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"tracepilot/phase1"
)

// 从固定仓库元数据读取受约束的提交标题，绝不把模型参数交给 shell。
func git(ctx context.Context, dir string, args ...string) ([]byte, error) {
	if dir == "" {
		return nil, unavailable
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, unavailable
	}
	if st, err := os.Stat(filepath.Join(abs, ".git")); err != nil || !st.IsDir() {
		return nil, unavailable
	}
	cmd := exec.CommandContext(ctx, "git", append([]string{"--no-pager", "-c", "safe.directory=" + filepath.ToSlash(abs), "-C", abs}, args...)...)
	cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_OPTIONAL_LOCKS=0"}
	for _, k := range []string{"SystemRoot", "WINDIR", "PATH", "TEMP", "TMP"} {
		if val := os.Getenv(k); val != "" {
			cmd.Env = append(cmd.Env, k+"="+val)
		}
	}
	b, err := cmd.Output()
	if err != nil || len(b) > 512<<10 {
		return nil, unavailable
	}
	return b, nil
}
func (c Config) changes(ctx context.Context, s Scope, kind string, limit int) (phase1.ToolResult, error) {
	r := good()
	b, err := git(ctx, c.GitDir, "log", "--all", "-n", "1000", "--no-show-signature", "--format=%ct%x09%h%x09%s", "--")
	if err != nil {
		return r, err
	}
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 6 || fields[2] != "tracepilot" || fields[3] != s.Service || !oneOf(fields[4], "deployment", "config", "feature_flag") || !word.MatchString(fields[5]) {
			continue
		}
		if kind != "all" && kind != fields[4] {
			continue
		}
		unix, err := strconv.ParseInt(fields[0], 10, 64)
		at := time.Unix(unix, 0).UTC()
		if err != nil || !s.has(at) {
			continue
		}
		if len(r.Items) == limit {
			r.Truncated = true
			break
		}
		r.Items = append(r.Items, phase1.Item{ID: fmt.Sprintf("C%d", len(r.Items)+1), At: at.Format(time.RFC3339Nano),
			Text: fmt.Sprintf("kind=%s version=%s commit=%s", fields[4], fields[5], fields[1])})
	}
	return r, nil
}
