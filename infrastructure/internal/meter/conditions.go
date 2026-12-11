package meter

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"

	"github.com/atticplaygroup/paid-services/infrastructure/internal/balance"
	accountpb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
	exchangepb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	"github.com/redis/go-redis/v9"
)

const PriceConditionHeader = "x-paid-price-condition"

var ErrNoEligibleEnvironment = errors.New("no eligible payment environment")

// PriceKey identifies the operator's price schedule for one environment.
func PriceKey(service string, coin exchangepb.CoinType, environment exchangepb.CoinEnvironment) string {
	return fmt.Sprintf("%s:%d:%d", service, coin, environment)
}

func MarginKey(coin exchangepb.CoinType, environment exchangepb.CoinEnvironment) string {
	return fmt.Sprintf("margin:%d:%d", coin, environment)
}

// SelectEnvironment checks the configured prices and margin for each enabled
// environment in the order requested by the payment protocol.
func SelectEnvironment(ctx context.Context, client redis.UniversalClient, balances balance.Store, principal, service string, conditions *accountpb.RequestPriceCondition) (exchangepb.CoinEnvironment, error) {
	if conditions.GetCoinType() != exchangepb.CoinType_COIN_TYPE_SUI {
		return 0, fmt.Errorf("unsupported coin type")
	}
	tiers := []struct {
		environment exchangepb.CoinEnvironment
		condition   *accountpb.EnvironmentCondition
	}{
		{exchangepb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET, conditions.GetDevnet()},
		{exchangepb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET, conditions.GetTestnet()},
		{exchangepb.CoinEnvironment_COIN_ENVIRONMENT_MAINNET, conditions.GetMainnet()},
	}
	for _, tier := range tiers {
		if !tier.condition.GetEnabled() {
			continue
		}
		store, err := balance.ForEnvironment(balances, int32(conditions.GetCoinType()), int32(tier.environment))
		if err != nil {
			return 0, err
		}
		amount, err := store.Get(ctx, principal)
		if errors.Is(err, balance.ErrNotFound) {
			continue
		}
		if err != nil {
			return 0, err
		}
		margin, err := client.Get(ctx, MarginKey(conditions.GetCoinType(), tier.environment)).Int64()
		if err != nil {
			return 0, fmt.Errorf("read margin: %w", err)
		}
		if amount <= margin {
			continue
		}
		prices, err := client.HGetAll(ctx, PriceKey(service, conditions.GetCoinType(), tier.environment)).Result()
		if err != nil {
			return 0, fmt.Errorf("read prices: %w", err)
		}
		if len(prices) == 0 {
			return 0, fmt.Errorf("price schedule is missing")
		}
		caps := make(map[string]*accountpb.PriceCondition, len(tier.condition.GetPriceConditions()))
		for _, condition := range tier.condition.GetPriceConditions() {
			name := condition.GetMeterType().String()
			if _, ok := accountpb.Usage_MeterType_name[int32(condition.GetMeterType())]; !ok || condition.GetMeterType() == accountpb.Usage_METER_TYPE_UNSPECIFIED || condition.GetUpperCap() < 0 || caps[name] != nil {
				return 0, fmt.Errorf("invalid or duplicate price condition")
			}
			caps[name] = condition
		}
		eligible := true
		for name, value := range prices {
			if _, ok := accountpb.Usage_MeterType_value[name]; !ok {
				return 0, fmt.Errorf("invalid price component %q", name)
			}
			price, err := strconv.ParseFloat(value, 64)
			if err != nil || price < 0 || math.IsNaN(price) || math.IsInf(price, 0) {
				return 0, fmt.Errorf("invalid price for %s", name)
			}
			condition := caps[name]
			if !condition.GetUseMarketPrice() && price > float64(condition.GetUpperCap()) {
				eligible = false
				break
			}
		}
		if eligible {
			return tier.environment, nil
		}
	}
	return 0, ErrNoEligibleEnvironment
}
