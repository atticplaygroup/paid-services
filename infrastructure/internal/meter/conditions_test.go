package meter

import (
	"context"
	"errors"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/balance"
	accountpb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
	exchangepb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	"github.com/redis/go-redis/v9"
)

func TestSelectEnvironment(t *testing.T) {
	server := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	ctx := context.Background()
	store := balance.NewRedisStore(client)
	coin := exchangepb.CoinType_COIN_TYPE_SUI
	devnet := exchangepb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET
	testnet := exchangepb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET
	mainnet := exchangepb.CoinEnvironment_COIN_ENVIRONMENT_MAINNET
	for _, environment := range []exchangepb.CoinEnvironment{devnet, testnet, mainnet} {
		scoped, err := balance.ForEnvironment(store, int32(coin), int32(environment))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := scoped.Increment(ctx, "principal", 11); err != nil {
			t.Fatal(err)
		}
		server.Set(MarginKey(coin, environment), "10")
		server.HSet(PriceKey("p:service", coin, environment), "METER_TYPE_EGRESS_BYTES", "5")
	}
	condition := func(cap int64) *accountpb.EnvironmentCondition {
		return &accountpb.EnvironmentCondition{Enabled: true, PriceConditions: []*accountpb.PriceCondition{{MeterType: accountpb.Usage_METER_TYPE_EGRESS_BYTES, UpperCap: cap}}}
	}
	request := &accountpb.RequestPriceCondition{CoinType: coin, Devnet: condition(5), Testnet: condition(5), Mainnet: condition(5)}
	check := func(want exchangepb.CoinEnvironment) {
		t.Helper()
		got, err := SelectEnvironment(ctx, client, store, "principal", "p:service", request)
		if err != nil || got != want {
			t.Fatalf("selected %s, error %v, want %s", got, err, want)
		}
	}
	check(devnet)
	request.Devnet.PriceConditions[0].UpperCap = 4
	check(testnet)
	server.Set(MarginKey(coin, testnet), "11")
	check(mainnet)
	request.Mainnet.Enabled = false
	if _, err := SelectEnvironment(ctx, client, store, "principal", "p:service", request); !errors.Is(err, ErrNoEligibleEnvironment) {
		t.Fatalf("expected no eligible environment, got %v", err)
	}
	request.Devnet.PriceConditions[0].UseMarketPrice = true
	check(devnet)
}

func TestAdmissionBoundaries(t *testing.T) {
	coin := exchangepb.CoinType_COIN_TYPE_SUI
	env := exchangepb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET
	condition := func(cap int64) *accountpb.PriceCondition {
		return &accountpb.PriceCondition{MeterType: accountpb.Usage_METER_TYPE_EGRESS_BYTES, UpperCap: cap}
	}
	for _, item := range []struct {
		name       string
		amount     int64
		enabled    bool
		conditions []*accountpb.PriceCondition
		admit      bool
	}{
		{"cap equality and one point above margin", 11, true, []*accountpb.PriceCondition{condition(5)}, true},
		{"cap below one resource price", 11, true, []*accountpb.PriceCondition{condition(4)}, false},
		{"margin equality", 10, true, []*accountpb.PriceCondition{condition(5)}, false},
		{"balance below margin", 9, true, []*accountpb.PriceCondition{condition(5)}, false},
		{"disabled funded tier", 11, false, []*accountpb.PriceCondition{condition(5)}, false},
		{"missing resource condition defaults to zero", 11, true, nil, false},
		{"zero cap", 11, true, []*accountpb.PriceCondition{condition(0)}, false},
		{"market price ignores zero cap", 11, true, []*accountpb.PriceCondition{{MeterType: accountpb.Usage_METER_TYPE_EGRESS_BYTES, UseMarketPrice: true}}, true},
		{"duplicate resource", 11, true, []*accountpb.PriceCondition{condition(5), condition(5)}, false},
		{"negative cap", 11, true, []*accountpb.PriceCondition{condition(-1)}, false},
		{"unknown resource", 11, true, []*accountpb.PriceCondition{{MeterType: 999, UpperCap: 5}}, false},
	} {
		t.Run(item.name, func(t *testing.T) {
			mr := miniredis.RunT(t)
			client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
			t.Cleanup(func() { _ = client.Close() })
			store := balance.NewRedisStore(client)
			scoped, err := balance.ForEnvironment(store, int32(coin), int32(env))
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			if _, err := scoped.Increment(ctx, "user", item.amount); err != nil {
				t.Fatal(err)
			}
			mr.Set(MarginKey(coin, env), "10")
			mr.HSet(PriceKey("p:service", coin, env), "METER_TYPE_EGRESS_BYTES", "5")
			request := &accountpb.RequestPriceCondition{CoinType: coin, Devnet: &accountpb.EnvironmentCondition{Enabled: item.enabled, PriceConditions: item.conditions}}
			selected, err := SelectEnvironment(ctx, client, store, "user", "p:service", request)
			if item.admit {
				if err != nil || selected != env {
					t.Fatalf("selection=%v error=%v", selected, err)
				}
			} else if err == nil || selected != 0 {
				t.Fatalf("ineligible request admitted: selection=%v error=%v", selected, err)
			}
			// Admission, including rejection, must never spend the balance.
			remaining, err := scoped.Get(ctx, "user")
			if err != nil || remaining != item.amount {
				t.Fatalf("balance=%d error=%v", remaining, err)
			}
		})
	}
}
