package deduction

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"connectrpc.com/connect"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
	exchangepb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	"github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
	"google.golang.org/protobuf/proto"
)

func TestScheduledFeedbackForwardsAuthorization(t *testing.T) {
	seen := make(chan string, 1)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/proto")
		response, _ := proto.Marshal(&pb.GetMeterFeedbackResponse{Feedback: &pb.MeterFeedback{TotalPrice: 25, CoinType: 1, CoinEnvironment: 3}})
		_, _ = w.Write(response)
	}))
	defer provider.Close()
	server, redis := setupBalanceBackendTest(t)
	server.feedbackTransport = http.DefaultTransport
	if err := redis.Set(utils.AuthzKey("user"), "100"); err != nil {
		t.Fatal(err)
	}
	request := connect.NewRequest(&pb.ScheduleExternalDeductionRequest{ExternalRequestId: "request", UserId: "user", FeedbackServiceAddress: provider.URL})
	request.Header().Set("Authorization", "Bearer proof")
	if _, err := server.ScheduleExternalDeduction(context.Background(), request); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-seen:
		if got != "Bearer proof" {
			t.Fatalf("feedback authorization = %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("feedback request not received")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if balance, _ := redis.Get(utils.AuthzKey("user")); balance == "75" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("feedback was not deducted")
}

func TestScheduledFeedbackDebitsOnlyTheAdmittedEnvironment(t *testing.T) {
	environment := int32(2)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-paid-price-condition") != "selected-testnet" {
			t.Errorf("feedback condition was not forwarded")
		}
		w.Header().Set("Content-Type", "application/proto")
		response, _ := proto.Marshal(&pb.GetMeterFeedbackResponse{Feedback: &pb.MeterFeedback{TotalPrice: 25, CoinType: 1, CoinEnvironment: environment}})
		_, _ = w.Write(response)
	}))
	defer provider.Close()
	server, redis := setupBalanceBackendTest(t)
	server.feedbackTransport = http.DefaultTransport
	key := utils.AuthzKey("user")
	redis.Set(key+":1:3", "100")
	redis.Set(key+":1:2", "100")
	sd := scheduledDeduction{userID: "user", externalRequestID: "request", feedbackServiceAddr: provider.URL, coinType: exchangepb.CoinType_COIN_TYPE_SUI, coinEnvironment: exchangepb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET, priceCondition: "selected-testnet"}
	server.executeExternalDeduction(sd)
	devnet, _ := redis.Get(key + ":1:3")
	testnet, _ := redis.Get(key + ":1:2")
	if devnet != "100" || testnet != "75" {
		t.Fatalf("devnet=%s testnet=%s", devnet, testnet)
	}
	environment = 3
	server.executeExternalDeduction(sd)
	testnet, _ = redis.Get(key + ":1:2")
	if testnet != "75" {
		t.Fatalf("mismatched feedback was deducted: %s", testnet)
	}
}

func TestFeedbackRejectsPrivateAddresses(t *testing.T) {
	for _, address := range []string{"127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "::1", "::ffff:192.168.1.1"} {
		if publicFeedbackIP(net.ParseIP(address)) {
			t.Errorf("accepted private address %s", address)
		}
	}
	if !publicFeedbackIP(net.ParseIP("8.8.8.8")) {
		t.Fatal("rejected public address")
	}
}
