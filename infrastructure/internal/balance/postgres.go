package balance

import (
	"context"
	"errors"
	"time"

	db "github.com/atticplaygroup/paid-services/infrastructure/internal/exchange/db/sqlc"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

type PostgresStore struct {
	pool        *pgxpool.Pool
	queries     *db.Queries
	coinType    int32
	environment int32
}

const DefaultTTL = utils.AccountDefaultTtl

func ttlInterval(ttl time.Duration) pgtype.Interval {
	return pgtype.Interval{
		Microseconds: ttl.Microseconds(),
		Valid:        true,
	}
}

func NewPostgresStore(ctx context.Context, databaseURL string) (*PostgresStore, error) {
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return &PostgresStore{pool: pool, queries: db.New(pool)}, nil
}

func (s *PostgresStore) Close() {
	s.pool.Close()
}

func (s *PostgresStore) Get(ctx context.Context, principal string) (int64, error) {
	if s.environment != 0 {
		var value int64
		err := s.pool.QueryRow(ctx, `SELECT balance FROM accounts WHERE principal = $1 AND coin_type = $2 AND coin_environment = $3 AND expire_time > CURRENT_TIMESTAMP`, principal, s.coinType, s.environment).Scan(&value)
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, ErrNotFound
		}
		return value, err
	}
	account, err := s.queries.QueryBalance(ctx, db.QueryBalanceParams{Principal: principal})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrNotFound
	}
	return account.Balance, err
}

func (s *PostgresStore) Increment(ctx context.Context, principal string, amount int64) (int64, error) {
	if s.environment != 0 {
		var value int64
		err := s.pool.QueryRow(ctx, `INSERT INTO accounts (principal, coin_type, coin_environment, balance, privilege, create_time, expire_time)
			VALUES ($1, $2, $3, $4, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + $5::interval)
			ON CONFLICT (principal, coin_type, coin_environment) DO UPDATE
			SET balance = accounts.balance + EXCLUDED.balance, expire_time = GREATEST(accounts.expire_time, EXCLUDED.expire_time)
			RETURNING balance`, principal, s.coinType, s.environment, amount, ttlInterval(DefaultTTL)).Scan(&value)
		return value, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	queries := db.New(tx)
	accountID, err := queries.LockAccountByPrincipal(ctx, db.LockAccountByPrincipalParams{Principal: principal})
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			return 0, err
		}
		if _, err := queries.InsertAccount(ctx, db.InsertAccountParams{
			Principal: principal,
			Balance:   amount,
			Ttl:       ttlInterval(DefaultTTL),
		}); err != nil {
			return 0, err
		}
	} else if err := queries.UpdateAccountBalance(ctx, db.UpdateAccountBalanceParams{
		BalanceChange: amount,
		Ttl:           ttlInterval(DefaultTTL),
		AccountID:     accountID,
	}); err != nil {
		return 0, err
	}

	finalAccount, err := queries.QueryBalance(ctx, db.QueryBalanceParams{Principal: principal})
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return finalAccount.Balance, nil
}

func (s *PostgresStore) Deduct(ctx context.Context, principal string, amount int64) (int64, error) {
	if s.environment != 0 {
		var value int64
		err := s.pool.QueryRow(ctx, `UPDATE accounts SET balance = balance - $4 WHERE principal = $1 AND coin_type = $2 AND coin_environment = $3 AND expire_time > CURRENT_TIMESTAMP AND balance >= $4 RETURNING balance`, principal, s.coinType, s.environment, amount).Scan(&value)
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, ErrNotFound
		}
		return value, err
	}
	balance, err := s.queries.DeductBalance(ctx, db.DeductBalanceParams{
		BalanceChange: -amount,
		Principal:     principal,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrNotFound
	}
	return balance, err
}

func (s *PostgresStore) RefreshTTL(ctx context.Context, principal string, ttl time.Duration) error {
	if s.environment != 0 {
		_, err := s.pool.Exec(ctx, `UPDATE accounts SET expire_time = CURRENT_TIMESTAMP + $4::interval WHERE principal = $1 AND coin_type = $2 AND coin_environment = $3 AND expire_time > CURRENT_TIMESTAMP`, principal, s.coinType, s.environment, ttlInterval(ttl))
		return err
	}
	return s.queries.ExtendAccountExpiry(ctx, db.ExtendAccountExpiryParams{
		Principal: principal,
		Ttl:       ttlInterval(ttl),
	})
}
