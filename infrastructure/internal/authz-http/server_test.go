package authzhttp

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"strconv"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/balance"
	metering "github.com/atticplaygroup/paid-services/infrastructure/internal/meter"
	"github.com/redis/go-redis/v9"

	"github.com/atticplaygroup/paid-services/infrastructure/pkg/dpop"

	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
	exchangepb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	corev3 "github.com/envoyproxy/go-control-plane/envoy/config/core/v3"
	authv3 "github.com/envoyproxy/go-control-plane/envoy/service/auth/v3"
	"google.golang.org/protobuf/types/known/structpb"
)

func setupAuthzServer(t *testing.T) (*Server, *miniredis.Miniredis) {
	t.Helper()
	mr, err := miniredis.Run()
	if err != nil {
		t.Fatalf("miniredis: %v", err)
	}
	t.Cleanup(mr.Close)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	srv, err := New(Config{
		RedisAddress:   mr.Addr(),
		BalanceBackend: "redis",
		AllowZeroBalanceHTUs: []string{
			"/account.v1.AccountService/CreditBalance",
			"/account.v1.AccountService/DepositOrCreateAccount",
		},
	})
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	return srv, mr
}

func testDPoPRequest(
	t *testing.T,
	mr *miniredis.Miniredis,
	priv *ecdsa.PrivateKey,
	method, scheme, host, path string,
	balance int,
) *authv3.CheckRequest {
	t.Helper()
	htu, err := dpop.HTU(scheme, host, path)
	if err != nil {
		t.Fatalf("build htu: %v", err)
	}
	proof, _, err := dpop.Mint(priv, method, htu)
	if err != nil {
		t.Fatalf("mint proof: %v", err)
	}
	res, err := dpop.NewVerifier(time.Minute).VerifyBearer("Bearer "+proof, method, htu)
	if err != nil {
		t.Fatalf("verify proof: %v", err)
	}
	principal, err := utils.PrincipalFromThumbprint(res.JKTBytes)
	if err != nil {
		t.Fatalf("principal: %v", err)
	}
	if balance >= 0 {
		if err := mr.Set(utils.AuthzKey(principal.String()), strconv.Itoa(balance)); err != nil {
			t.Fatalf("seed balance: %v", err)
		}
	}
	return &authv3.CheckRequest{
		Attributes: &authv3.AttributeContext{
			Request: &authv3.AttributeContext_Request{
				Http: &authv3.AttributeContext_HttpRequest{
					Method: method,
					Scheme: scheme,
					Host:   host,
					Path:   path,
					Headers: map[string]string{
						"authorization": "Bearer " + proof,
						":authority":    host,
					},
				},
			},
		},
	}
}

func testKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	return key
}

func TestCheckAllowsPositiveRedisBalance(t *testing.T) {
	srv, mr := setupAuthzServer(t)
	req := testDPoPRequest(t, mr, testKey(t), "POST", "http", "provider.example:8080", pb.AccountService_GetBalance_FullMethodName, 12345)
	res, err := srv.check(context.Background(), req)
	if err != nil {
		t.Fatalf("check: %v", err)
	}
	if res.GetStatus().GetCode() != 0 {
		t.Fatalf("unexpected denial: %s", res.GetStatus().GetMessage())
	}
}

func TestCheckDeniesZeroBalanceOutsideAllowList(t *testing.T) {
	srv, mr := setupAuthzServer(t)
	req := testDPoPRequest(t, mr, testKey(t), "POST", "http", "provider.example:8080", pb.AccountService_GetBalance_FullMethodName, 0)
	res, err := srv.check(context.Background(), req)
	if err != nil {
		t.Fatalf("check: %v", err)
	}
	if res.GetStatus().GetCode() != 7 {
		t.Fatalf("expected permission denied, got %d: %s", res.GetStatus().GetCode(), res.GetStatus().GetMessage())
	}
}

func TestCheckAllowsDepositOrCreateAccountAtZeroBalance(t *testing.T) {
	srv, mr := setupAuthzServer(t)
	req := testDPoPRequest(t, mr, testKey(t), "POST", "http", "provider.example:8080", pb.AccountService_DepositOrCreateAccount_FullMethodName, -1)
	res, err := srv.check(context.Background(), req)
	if err != nil {
		t.Fatalf("check: %v", err)
	}
	if res.GetStatus().GetCode() != 0 {
		t.Fatalf("unexpected denial: %s", res.GetStatus().GetMessage())
	}
}

func TestBootstrapRequiresExactPathAndRemovesInternalHeaders(t *testing.T) {
	srv, mr := setupAuthzServer(t)
	srv.multiEnvironment = true
	key := testKey(t)
	path := pb.AccountService_DepositOrCreateAccount_FullMethodName
	req := testDPoPRequest(t, mr, key, "POST", "http", "provider.example:8080", path, -1)
	req.Attributes.Request.Http.Headers["x-paid-coin-environment"] = "1"
	res, err := srv.check(context.Background(), req)
	if err != nil || res.GetStatus().GetCode() != 0 {
		t.Fatalf("bootstrap: %v %v", res, err)
	}
	if got := res.GetOkResponse().GetHeadersToRemove(); len(got) != 2 {
		t.Fatalf("internal headers not removed: %v", got)
	}
	for _, suffix := range []string{"/other", "Extra"} {
		req := testDPoPRequest(t, mr, key, "POST", "http", "provider.example:8080", path+suffix, -1)
		res, err := srv.check(context.Background(), req)
		if err != nil || res.GetStatus().GetCode() == 0 {
			t.Fatalf("lookalike path admitted: %v %v", res, err)
		}
	}
}

func TestMultiEnvironmentSelectionSetsAuthenticatedMetadata(t *testing.T) {
	srv, mr := setupAuthzServer(t)
	srv.multiEnvironment = true
	req := testDPoPRequest(t, mr, testKey(t), "POST", "https", "provider.example", "/service", -1)
	req.Attributes.RouteMetadataContext = &corev3.Metadata{FilterMetadata: map[string]*structpb.Struct{"paid.meter": {Fields: map[string]*structpb.Value{"service": structpb.NewStringValue("service")}}}}
	req.Attributes.Request.Http.Headers[metering.PriceConditionHeader] = `{"coinType":"COIN_TYPE_SUI","devnet":{"enabled":true,"priceConditions":[{"meterType":"METER_TYPE_EGRESS_BYTES","upperCap":"4"}]},"testnet":{"enabled":true,"priceConditions":[{"meterType":"METER_TYPE_EGRESS_BYTES","useMarketPrice":true}]}}`
	proof, err := dpop.NewVerifier(time.Minute).VerifyBearer(req.Attributes.Request.Http.Headers["authorization"], "POST", "https://provider.example/service")
	if err != nil {
		t.Fatal(err)
	}
	principal, err := utils.PrincipalFromThumbprint(proof.JKTBytes)
	if err != nil {
		t.Fatal(err)
	}
	for _, env := range []exchangepb.CoinEnvironment{exchangepb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET, exchangepb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET} {
		store, err := balance.ForEnvironment(srv.balanceStore, 1, int32(env))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Increment(context.Background(), principal.String(), 11); err != nil {
			t.Fatal(err)
		}
		mr.Set(metering.MarginKey(exchangepb.CoinType_COIN_TYPE_SUI, env), "10")
		mr.HSet(metering.PriceKey("p:service", exchangepb.CoinType_COIN_TYPE_SUI, env), "METER_TYPE_EGRESS_BYTES", "5")
	}
	res, err := srv.check(context.Background(), req)
	if err != nil || res.GetStatus().GetCode() != 0 {
		t.Fatalf("check: %v %v", res, err)
	}
	if got := res.GetDynamicMetadata().GetFields()["coin_environment"].GetStringValue(); got != "2" {
		t.Fatalf("selected environment %q", got)
	}
	var stamped bool
	for _, h := range res.GetOkResponse().GetHeaders() {
		if h.GetHeader().GetKey() == "x-paid-coin-environment" && h.GetHeader().GetValue() == "2" && h.GetAppendAction() == corev3.HeaderValueOption_OVERWRITE_IF_EXISTS_OR_ADD {
			stamped = true
		}
	}
	if !stamped {
		t.Fatal("selected environment not safely stamped")
	}
}

func TestMultiEnvironmentRejectsMissingAndMalformedConditions(t *testing.T) {
	for _, value := range []string{"", "{", `{"coinType":1}`, `{"coinType":1,"devnet":{"enabled":false}}`, `{"coinType":1,"devnet":true}`, `{"unknownField":true}`} {
		t.Run(value, func(t *testing.T) {
			srv, mr := setupAuthzServer(t)
			srv.multiEnvironment = true
			req := testDPoPRequest(t, mr, testKey(t), "POST", "https", "provider.example", "/service", 100)
			req.Attributes.Request.Http.Headers[metering.PriceConditionHeader] = value
			res, err := srv.check(context.Background(), req)
			if err != nil || res.GetDeniedResponse() == nil {
				t.Fatalf("condition %q was not refused: response=%v error=%v", value, res, err)
			}
			if res.GetOkResponse() != nil {
				t.Fatal("rejected conditions produced upstream authorization")
			}
		})
	}
}

func TestFeedbackRequiresBalanceAboveSelectedEnvironmentMargin(t *testing.T) {
	srv, mr := setupAuthzServer(t)
	srv.multiEnvironment = true
	path := pb.AccountService_GetMeterFeedback_FullMethodName
	key := testKey(t)
	req := testDPoPRequest(t, mr, key, "POST", "https", "provider.example", path, -1)
	req.Attributes.RouteMetadataContext = &corev3.Metadata{FilterMetadata: map[string]*structpb.Struct{"paid.meter": {Fields: map[string]*structpb.Value{"service": structpb.NewStringValue("feedback")}}}}
	req.Attributes.Request.Http.Headers[metering.PriceConditionHeader] = `{"coinType":"COIN_TYPE_SUI","testnet":{"enabled":true,"priceConditions":[{"meterType":"METER_TYPE_EGRESS_BYTES","useMarketPrice":true}]}}`
	proof, err := dpop.NewVerifier(time.Minute).VerifyBearer(req.Attributes.Request.Http.Headers["authorization"], "POST", "https://provider.example"+path)
	if err != nil {
		t.Fatal(err)
	}
	principal, err := utils.PrincipalFromThumbprint(proof.JKTBytes)
	if err != nil {
		t.Fatal(err)
	}
	env := exchangepb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET
	mr.Set(metering.MarginKey(exchangepb.CoinType_COIN_TYPE_SUI, env), "10")
	mr.HSet(metering.PriceKey("p:feedback", exchangepb.CoinType_COIN_TYPE_SUI, env), "METER_TYPE_EGRESS_BYTES", "0")
	store, err := balance.ForEnvironment(srv.balanceStore, 1, int32(env))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Increment(context.Background(), principal.String(), 10); err != nil {
		t.Fatal(err)
	}
	res, err := srv.check(context.Background(), req)
	if err != nil || res.GetStatus().GetCode() == 0 {
		t.Fatalf("feedback admitted at margin: %v %v", res, err)
	}
	if _, err := store.Increment(context.Background(), principal.String(), 1); err != nil {
		t.Fatal(err)
	}
	fresh := testDPoPRequest(t, mr, key, "POST", "https", "provider.example", path, -1)
	req.Attributes.Request.Http.Headers["authorization"] = fresh.Attributes.Request.Http.Headers["authorization"]
	res, err = srv.check(context.Background(), req)
	if err != nil || res.GetStatus().GetCode() != 0 {
		t.Fatalf("feedback rejected above margin: %v %v", res, err)
	}
}

func TestCORSHeadersDoNotBypassAuthentication(t *testing.T) {
	srv, _ := setupAuthzServer(t)
	for _, tc := range []struct {
		name, method string
		headers      map[string]string
		allowed      bool
	}{
		{"preflight reaching authz", "OPTIONS", map[string]string{"origin": "null", "access-control-request-method": "POST"}, false},
		{"bare options", "OPTIONS", nil, false},
		{"actual RPC", "POST", map[string]string{"origin": "null", "access-control-request-method": "POST"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := &authv3.CheckRequest{Attributes: &authv3.AttributeContext{Request: &authv3.AttributeContext_Request{Http: &authv3.AttributeContext_HttpRequest{
				Method: tc.method, Scheme: "https", Host: "index.example", Path: "/index.v1.IndexService/SearchProvider", Headers: tc.headers,
			}}}}
			res, err := srv.Check(context.Background(), req)
			if err != nil {
				t.Fatal(err)
			}
			if (res.GetStatus().GetCode() == 0) != tc.allowed {
				t.Fatalf("allowed=%v response=%v", tc.allowed, res)
			}
		})
	}
}
