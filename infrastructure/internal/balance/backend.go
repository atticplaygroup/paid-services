package balance

import (
	"context"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	BackendRedis      = "redis"
	BackendExchangeDB = "exchange-db"
	connectTimeout    = 5 * time.Second
)

func NewStore(ctx context.Context, backend string, redisClient redis.UniversalClient, exchangeDatabaseURL string) (Store, error) {
	switch backend {
	case "", BackendRedis:
		pingCtx, cancel := context.WithTimeout(ctx, connectTimeout)
		defer cancel()
		if err := redisClient.Ping(pingCtx).Err(); err != nil {
			return nil, fmt.Errorf("connect redis: %w", err)
		}
		return NewRedisStore(redisClient), nil
	case BackendExchangeDB:
		connectCtx, cancel := context.WithTimeout(ctx, connectTimeout)
		defer cancel()
		return NewPostgresStore(connectCtx, exchangeDatabaseURL)
	default:
		return nil, fmt.Errorf("unsupported balance backend: %s", backend)
	}
}

// Single-environment Exchange deployments still use the environment-scoped
// accounts table; an unspecified request targets their configured environment.
func DefaultExchangeEnvironment(store Store, backend string, multi bool, coin, environment int32) (Store, error) {
	if backend != BackendExchangeDB || multi || coin == 0 || environment == 0 {
		return store, nil
	}
	return ForEnvironment(store, coin, environment)
}
