package server

import (
	"context"
	"crypto/ed25519"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/account"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/exchange"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/middleware"
	apb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1/accountconnect"
	epb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1/exchangeconnect"
	"github.com/block-vision/sui-go-sdk/signer"
	"google.golang.org/protobuf/types/known/durationpb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestExchangeReceiptCreditsMatchingAccountEnvironment(t *testing.T) {
	const principal = "bahi5maysedbh6ptlcffjzyketz3jqjayeqmykmqohg35xqr6r2p2h3nhubn6s"
	const buyer = "fixture-buyer"
	now := time.Now().UTC()
	secret := ed25519.NewKeyFromSeed(make([]byte, ed25519.SeedSize))
	wallet := signer.NewSigner(make([]byte, ed25519.SeedSize))
	auth := exchange.Auth{Secret: secret, MessageAuthTimeout: time.Minute, Clock: fakeClock{now: now}}
	payment := func(amount int64) *fakePaymentClient {
		return &fakePaymentClient{info: &exchange.DepositTransferInfo{TransferInfo: &exchange.TransferInfo{Amount: amount, Address: wallet.Address}, Epoch: 2}}
	}
	ex := &Server{config: &exchange.Config{MaxExpirationExtension: 1000, TokenSigningPrivateKey: secret, TokenSigningKeyId: "key", TokenIssuer: "https://exchange.example", TokenTtl: time.Minute}, auth: auth, store: setupExchangeStore(t), paymentClients: map[epb.CoinEnvironment]exchange.PaymentClient{epb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET: payment(100), epb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET: payment(200)}}
	// Envoy normally authenticates the request and injects this session.
	session := func(user string, next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(middleware.WithSession(r.Context(), &middleware.Session{UserId: user, RequestId: "fixture"})))
		})
	}
	emux := http.NewServeMux()
	path, handler := exchangeconnect.NewExchangeServiceHandler(ex)
	emux.Handle(path, session(buyer, handler))
	emux.HandleFunc("/.well-known/jwks.json", ex.HandleJWKS)
	exchangeHTTP := httptest.NewServer(emux)
	defer exchangeHTTP.Close()
	mr := miniredis.RunT(t)
	host, rawPort, err := net.SplitHostPort(mr.Addr())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.ParseUint(rawPort, 10, 16)
	if err != nil {
		t.Fatal(err)
	}
	acct, err := account.NewServer(&account.Config{RedisHost: host, RedisPort: uint16(port), BalanceBackend: "redis", ValidAudience: principal, ValidCoinType: 1, MultiEnvironment: true, TrustedIssuers: []account.TrustedIssuer{{Issuer: "https://exchange.example", JWKSURL: exchangeHTTP.URL + "/.well-known/jwks.json"}}})
	if err != nil {
		t.Fatal(err)
	}
	amux := http.NewServeMux()
	path, handler = accountconnect.NewAccountServiceHandler(acct)
	amux.Handle(path, session(principal, handler))
	accountHTTP := httptest.NewServer(amux)
	defer accountHTTP.Close()
	exchangeClient := exchangeconnect.NewExchangeServiceClient(exchangeHTTP.Client(), exchangeHTTP.URL)
	accountClient := accountconnect.NewAccountServiceClient(accountHTTP.Client(), accountHTTP.URL)
	ctx := context.Background()
	challenge, err := auth.GetChallenge(wallet.Address, now)
	if err != nil {
		t.Fatal(err)
	}
	signed, err := wallet.SignPersonalMessageV1(string(challenge[:]))
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		env               epb.CoinEnvironment
		digest            string
		deposit, purchase int64
	}{{epb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET, "dev-digest", 100, 30}, {epb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET, "test-digest", 200, 40}} {
		_, err := exchangeClient.Deposit(ctx, connect.NewRequest(&epb.DepositRequest{Ttl: durationpb.New(10 * time.Minute), CoinEnvironment: item.env, Proof: &epb.SuiDepositProof{ChainDigest: item.digest, StartTime: timestamppb.New(now), Challenge: challenge[:], Signature: signed.Signature}}))
		if err != nil {
			t.Fatal(err)
		}
		receipt, err := exchangeClient.BuyPoints(ctx, connect.NewRequest(&epb.BuyPointsRequest{Audience: principal, Amount: item.purchase, CoinType: epb.CoinType_COIN_TYPE_SUI, CoinEnvironment: item.env}))
		if err != nil {
			t.Fatal(err)
		}
		request := connect.NewRequest(&apb.DepositOrCreateAccountRequest{Jwt: receipt.Msg.GetToken()})
		if _, err := accountClient.DepositOrCreateAccount(ctx, request); err != nil {
			t.Fatalf("redeem %v: %v", item.env, err)
		}
		if _, err := accountClient.DepositOrCreateAccount(ctx, connect.NewRequest(&apb.DepositOrCreateAccountRequest{Jwt: receipt.Msg.GetToken()})); err == nil {
			t.Fatal("receipt replay accepted")
		}
		balance, err := accountClient.GetBalance(ctx, connect.NewRequest(&apb.GetBalanceRequest{CoinType: epb.CoinType_COIN_TYPE_SUI, CoinEnvironment: item.env}))
		if err != nil || balance.Msg.GetBalance() != item.purchase {
			t.Fatalf("environment %v balance=%v error=%v", item.env, balance, err)
		}
		other := epb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET
		if item.env == other {
			other = epb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET
		}
		otherBalance, otherErr := accountClient.GetBalance(ctx, connect.NewRequest(&apb.GetBalanceRequest{CoinType: epb.CoinType_COIN_TYPE_SUI, CoinEnvironment: other}))
		if item.env == epb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET && otherErr == nil {
			t.Fatalf("devnet receipt credited testnet: %v", otherBalance)
		}
		if item.env == epb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET && (otherErr != nil || otherBalance.Msg.GetBalance() != 30) {
			t.Fatalf("testnet receipt changed devnet balance: %v, %v", otherBalance, otherErr)
		}
		var left int64
		if err := ex.store.GetConn().QueryRow(ctx, "SELECT balance FROM accounts WHERE principal=$1 AND coin_type=1 AND coin_environment=$2", buyer, item.env).Scan(&left); err != nil || left != item.deposit-item.purchase {
			t.Fatalf("exchange balance=%d err=%v", left, err)
		}
	}
}
