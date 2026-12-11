package balance

import (
	"context"
	"errors"
	"fmt"
	"time"
)

var ErrNotFound = errors.New("balance not found")

type Store interface {
	Get(ctx context.Context, principal string) (int64, error)
	Increment(ctx context.Context, principal string, amount int64) (int64, error)
	Deduct(ctx context.Context, principal string, amount int64) (int64, error)
	RefreshTTL(ctx context.Context, principal string, ttl time.Duration) error
}

// ForEnvironment selects a separate balance for a coin and network.
// The zero values retain the existing single-balance behavior for callers
// that have not selected an environment.
func ForEnvironment(store Store, coinType, environment int32) (Store, error) {
	if coinType == 0 && environment == 0 {
		return store, nil
	}
	if coinType != 1 || environment < 1 || environment > 4 {
		return nil, fmt.Errorf("unsupported coin type %d or environment %d", coinType, environment)
	}
	switch scoped := store.(type) {
	case *RedisStore:
		return &RedisStore{client: scoped.client, coinType: coinType, environment: environment}, nil
	case *PostgresStore:
		return &PostgresStore{pool: scoped.pool, queries: scoped.queries, coinType: coinType, environment: environment}, nil
	default:
		return nil, errors.New("balance store does not support coin environments")
	}
}
