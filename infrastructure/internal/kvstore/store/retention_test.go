package store

import (
	"math"
	"testing"
	"time"
)

func TestRoundRetentionExtension(t *testing.T) {
	for _, tc := range []struct{ requested, want time.Duration }{
		{time.Second, RetentionUnit},
		{RetentionUnit, RetentionUnit},
		{RetentionUnit + time.Second, 2 * RetentionUnit},
	} {
		got, err := roundRetentionExtension(tc.requested)
		if err != nil || got != tc.want {
			t.Fatalf("round %v = %v, %v; want %v", tc.requested, got, err, tc.want)
		}
	}
	if _, err := roundRetentionExtension(time.Duration(math.MaxInt64)); err == nil {
		t.Fatal("unrepresentable rounded extension should fail")
	}
}
