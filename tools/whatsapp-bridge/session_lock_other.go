//go:build !darwin && !linux

package main

import "errors"

const noFollowFlag = 0

func holdBridgeSessionLock(_ string) (func(), error) {
	return nil, errors.New("session_lock_unsupported")
}
