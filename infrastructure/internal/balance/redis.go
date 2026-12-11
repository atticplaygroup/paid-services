package balance

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"github.com/redis/go-redis/v9"
)

type RedisStore struct {
	client      redis.UniversalClient
	coinType    int32
	environment int32
}

func NewRedisStore(client redis.UniversalClient) *RedisStore {
	return &RedisStore{client: client}
}

func (s *RedisStore) Get(ctx context.Context, principal string) (int64, error) {
	value, err := s.client.Get(ctx, s.key(principal)).Result()
	if err == redis.Nil {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	balance, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0, err
	}
	return balance, nil
}

func (s *RedisStore) Increment(ctx context.Context, principal string, amount int64) (int64, error) {
	return s.client.IncrBy(ctx, s.key(principal), amount).Result()
}

func (s *RedisStore) Deduct(ctx context.Context, principal string, amount int64) (int64, error) {
	return s.client.DecrBy(ctx, s.key(principal), amount).Result()
}

func (s *RedisStore) RefreshTTL(ctx context.Context, principal string, ttl time.Duration) error {
	return s.client.Expire(ctx, s.key(principal), ttl).Err()
}

func (s *RedisStore) key(principal string) string {
	key := utils.AuthzKey(principal)
	if s.environment != 0 {
		key = fmt.Sprintf("%s:%d:%d", key, s.coinType, s.environment)
	}
	return key
}
