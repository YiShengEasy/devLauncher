package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"time"

	"example.invalid/devlauncher/physical-rtc/diag"
)

// The parent owns the authorization pipe. EOF also stops an orphaned check.
func directCheck() {
	input := bufio.NewReader(os.Stdin)
	line, err := input.ReadString('\n')
	if err != nil || len(line) != 65 {
		return
	}
	auth := line[:64]
	if _, err = hex.DecodeString(auth); err != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { io.Copy(io.Discard, input); cancel() }()
	output := json.NewEncoder(os.Stdout)
	write := func(r diag.Report) {
		r.Token = ""
		if output.Encode(r) != nil {
			cancel()
		}
	}
	first := true
	for ctx.Err() == nil {
		n, e := hardware()
		pause := 4 * time.Second
		if e == nil && n.primary.Name == "en0" && n.source.To4() != nil {
			b := diag.Bind{IP: n.source.To4(), Interface: "en0", Control: bind(n.primary.Index)}
			if first {
				first = false
				write(diag.Report{Status: "en0 入站自检", Mac: diag.En0Check(ctx, b, auth)})
			}
			r := diag.Check(ctx, b, auth, false, write)
			if r.Error != "" {
				write(r)
			} else {
				pause = time.Second
			}
			if r.Unpair {
				return
			}
		} else {
			write(diag.Report{Error: "en0 不可用"})
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(pause):
		}
	}
}
