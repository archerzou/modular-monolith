package common

import "time"

// Clock returns the current UTC time. Tests pass a fixed function; production uses SystemClock.
type Clock func() time.Time

// NowUTC returns the clock's current time in UTC.
func (c Clock) NowUTC() time.Time { return c().UTC() }

// SystemClock reads the wall clock.
func SystemClock() time.Time { return time.Now().UTC() }
