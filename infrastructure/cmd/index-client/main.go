package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"time"

	"connectrpc.com/connect"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/account"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/index"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/certjws"
	cashier "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/cashier/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/cashier/v1/cashierconnect"
	exchange "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	indexpb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/index/v1"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
)

type config struct {
	Indices          []string                     `json:"indices"`
	Advertisements   []map[string]json.RawMessage `json:"advertisements"`
	Functionality    json.RawMessage              `json:"functionality"`
	ProviderScorings []json.RawMessage            `json:"providerScorings"`
	Lifetime         string                       `json:"lifetime"`
	PriceSources     map[string]string            `json:"priceSources"`
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	raw, err := os.ReadFile(os.Getenv("INDEX_CLIENT_CONFIG"))
	if err != nil {
		return fmt.Errorf("read index-client config: %w", err)
	}
	var cfg config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return err
	}

	address, principal := os.Getenv("CASHIER_ADDRESS"), os.Getenv("CASHIER_PRINCIPAL")
	if address == "" || principal == "" {
		return fmt.Errorf("CASHIER_ADDRESS and CASHIER_PRINCIPAL are required")
	}
	httpClient := &http.Client{Timeout: 2 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	client := cashierconnect.NewCashierServiceClient(httpClient, address, connect.WithProtoJSON())
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	token := func(ctx context.Context, destination string) (string, error) {
		request := connect.NewRequest(&cashier.GetAccessTokenRequest{
			Htu: destination, Htm: http.MethodPost,
			PreferredPaymentCoin:        exchange.PaymentCoin_PAYMENT_COIN_SUI,
			PreferredPaymentEnvironment: exchange.PaymentEnvironment_PAYMENT_ENVIRONMENT_DEVNET,
		})
		request.Header().Set("X-User-Id", principal)
		request.Header().Set("X-Request-Id", uuid.NewString())
		reply, err := client.GetAccessToken(ctx, request)
		if err != nil {
			return "", err
		}
		return reply.Msg.GetAccessToken(), nil
	}
	if len(os.Args) == 2 && os.Args[1] == "resolve" {
		origin, err := resolve(ctx, cfg, httpClient, token)
		if err != nil {
			return err
		}
		fmt.Println(origin)
		return nil
	}
	if len(os.Args) != 1 {
		return fmt.Errorf("usage: index-client [resolve]")
	}
	certificate, err := os.ReadFile(os.Getenv("INDEX_CLIENT_CERT_FILE"))
	if err != nil {
		return fmt.Errorf("read index-client certificate: %w", err)
	}
	key, err := os.ReadFile(os.Getenv("INDEX_CLIENT_KEY_FILE"))
	if err != nil {
		return fmt.Errorf("read index-client key: %w", err)
	}
	signer, err := certjws.NewSigner(certificate, key)
	if err != nil {
		return err
	}

	return publish(ctx, cfg, httpClient, signer, token)
}

func validOrigin(origin string) bool {
	u, err := url.Parse(origin)
	return err == nil && u.Hostname() != "" && (u.Scheme == "https" || u.Scheme == "http") &&
		u.User == nil && u.Path == "" && !u.ForceQuery && u.RawQuery == "" && u.Fragment == ""
}

func publish(ctx context.Context, cfg config, httpClient *http.Client, signer *certjws.Signer, token func(context.Context, string) (string, error)) error {
	lifetime, err := time.ParseDuration(cfg.Lifetime)
	if err != nil || lifetime <= 0 || lifetime > 30*24*time.Hour || len(cfg.Indices) == 0 || len(cfg.Advertisements) == 0 {
		return fmt.Errorf("at least one index and advertisement and a lifetime between zero and 30 days are required")
	}
	for _, origin := range cfg.Indices {
		if !validOrigin(origin) {
			return fmt.Errorf("invalid index origin %q", origin)
		}
	}
	var problems []error
	for _, ad := range cfg.Advertisements {
		var version string
		if err := json.Unmarshal(ad["version"], &version); err != nil {
			return fmt.Errorf("advertisement must specify its version: %w", err)
		}
		var path string
		switch version {
		case "paid.index.discovery.v1":
			path = index.MetaAdvertisementPath
		case "paid.kvstore.discovery.v1":
			path = index.CollectionAdvertisementPath
		case "paid.provider.discovery.v1":
			path = index.ServiceAdvertisementPath
		default:
			return fmt.Errorf("unsupported advertisement version %q", version)
		}
		now := time.Now().UTC()
		if path == index.ServiceAdvertisementPath {
			var advertisement map[string]json.RawMessage
			if err := json.Unmarshal(ad["advertisement"], &advertisement); err != nil {
				return err
			}
			if err := refreshProviders(advertisement, now, now.Add(lifetime)); err != nil {
				return err
			}
			if err := refreshPrices(ctx, advertisement, cfg.PriceSources, httpClient); err != nil {
				return err
			}
			ad["advertisement"], err = json.Marshal(advertisement)
		} else {
			ad["expire_time"], err = now.Add(lifetime).MarshalJSON()
		}
		if err != nil {
			return err
		}
		payload, err := json.Marshal(ad)
		if err != nil {
			return err
		}
		signature, err := signer.Sign(payload)
		if err != nil {
			return err
		}
		body, err := json.Marshal(map[string]string{"signature": signature})
		if err != nil {
			return err
		}
		for _, origin := range cfg.Indices {
			destination := origin + path
			if err := publishAdvertisement(ctx, httpClient, token, destination, body); err != nil {
				problems = append(problems, fmt.Errorf("publish to %s: %w", destination, err))
			}
		}
	}
	return errors.Join(problems...)
}

func refreshPrices(ctx context.Context, advertisement map[string]json.RawMessage, sources map[string]string, client *http.Client) error {
	if len(sources) == 0 {
		return nil
	}
	var providers []map[string]json.RawMessage
	if err := json.Unmarshal(advertisement["providers"], &providers); err != nil {
		return err
	}
	for _, raw := range providers {
		data, err := json.Marshal(raw)
		if err != nil {
			return err
		}
		provider := new(indexpb.Provider)
		if err := protojson.Unmarshal(data, provider); err != nil {
			return fmt.Errorf("decode price provider: %w", err)
		}
		origin, ok := sources[provider.GetOrigin()]
		if !ok {
			continue
		}
		if !validOrigin(origin) {
			return fmt.Errorf("invalid price source origin %q", origin)
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+account.PriceDiscoveryPath, nil)
		if err != nil {
			return err
		}
		response, err := client.Do(request)
		if err != nil {
			return fmt.Errorf("fetch provider prices: %w", err)
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			return fmt.Errorf("price source returned HTTP %d", response.StatusCode)
		}
		var document struct {
			Prices []account.PriceRecord `json:"prices"`
		}
		err = json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&document)
		response.Body.Close()
		if err != nil {
			return fmt.Errorf("decode provider prices: %w", err)
		}
		var schedules []map[string]any
		for _, record := range document.Prices {
			if record.CoinType == int32(provider.CoinType) && record.CoinEnvironment == int32(provider.CoinEnvironment) {
				schedules = append(schedules, map[string]any{"service": record.Service, "unitPrices": record.UnitPrices})
			}
		}
		if len(schedules) == 0 {
			return fmt.Errorf("no prices for provider %s environment %s", provider.Origin, provider.CoinEnvironment)
		}
		raw["priceSchedules"], err = json.Marshal(schedules)
		if err != nil {
			return err
		}
	}
	data, err := json.Marshal(providers)
	if err != nil {
		return err
	}
	advertisement["providers"] = data
	return nil
}

func refreshProviders(advertisement map[string]json.RawMessage, now, expiry time.Time) error {
	var providers []map[string]json.RawMessage
	if err := json.Unmarshal(advertisement["providers"], &providers); err != nil {
		return fmt.Errorf("service advertisement requires providers: %w", err)
	}
	updateTime, _ := now.MarshalJSON()
	expireTime, _ := expiry.MarshalJSON()
	for _, provider := range providers {
		if provider == nil {
			return fmt.Errorf("provider cannot be null")
		}
		provider["updateTime"] = updateTime
		provider["expireTime"] = expireTime
	}
	var err error
	advertisement["providers"], err = json.Marshal(providers)
	return err
}

func publishAdvertisement(ctx context.Context, client *http.Client, token func(context.Context, string) (string, error), destination string, body []byte) error {
	accessToken, err := token(ctx, destination)
	if err != nil {
		return err
	}
	if accessToken == "" {
		return fmt.Errorf("cashier returned an empty access token")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, destination, bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+accessToken)
	request.Header.Set("X-Paid-Price-Condition", devnetMarketCondition)
	request.Header.Set("X-Request-Id", uuid.NewString())
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	message, err := io.ReadAll(io.LimitReader(response.Body, 4096))
	if err != nil {
		return err
	}
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d: %s", response.StatusCode, message)
	}
	log.Printf("published advertisement to %s", destination)
	return nil
}
