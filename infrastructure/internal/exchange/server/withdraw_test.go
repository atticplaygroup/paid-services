package server

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/exchange"
	db "github.com/atticplaygroup/paid-services/infrastructure/internal/exchange/db/sqlc"
	"github.com/atticplaygroup/paid-services/infrastructure/internal/exchange/store"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/exchange/v1"
	v2 "github.com/block-vision/sui-go-sdk/pb/sui/rpc/v2"
	"github.com/jackc/pgx/v5/pgtype"
)

type withdrawalStatusClient struct {
	fakePaymentClient
	statuses     map[string]exchange.TransactionStatus
	failedDigest string
}

type payoutClient struct {
	fakePaymentClient
	digest    string
	transfers []exchange.TransferInfo
	paid      int
}

func (c *payoutClient) PrepareWithdrawTransaction(_ context.Context, transfers []exchange.TransferInfo, _ uint64) (*exchange.WithdrawInformation, error) {
	c.transfers = append(c.transfers, transfers...)
	name := "transaction"
	return &exchange.WithdrawInformation{Transaction: &v2.Transaction{Digest: &c.digest, Bcs: &v2.Bcs{Name: &name, Value: []byte{1}}}}, nil
}

func (c *payoutClient) Withdraw(_ context.Context, _ *exchange.WithdrawInformation) (string, error) {
	c.paid++
	return c.digest, nil
}

func TestBatchPayoutUsesSelectedChain(t *testing.T) {
	s := setupExchangeStore(t)
	ctx := context.Background()
	for _, env := range []pb.CoinEnvironment{pb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET, pb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET} {
		_, err := s.UpsertAccountTx(ctx, &store.UpsertAccountTxParams{Digest: fmt.Sprintf("deposit-%d", env), UpsertAccountParams: db.UpsertAccountParams{Principal: "seller", CoinType: 1, CoinEnvironment: int32(env), Balance: 100, Privilege: "user", Ttl: pgtype.Interval{Microseconds: 3600000000, Valid: true}}})
		if err != nil {
			t.Fatal(err)
		}
		_, err = s.WithdrawTx(ctx, store.WithdrawTxParams{WithdrawAll: true, StartWithdrawalParams: db.StartWithdrawalParams{Principal: "seller", CoinType: 1, CoinEnvironment: int32(env), WithdrawAddress: []byte{byte(env)}, PriorityFee: 10}})
		if err != nil {
			t.Fatal(err)
		}
	}
	dev := &payoutClient{digest: strings.Repeat("1", 43)}
	testnet := &payoutClient{digest: strings.Repeat("2", 43)}
	server := &Server{config: &exchange.Config{WithdrawRecipientCount: 10, WithdrawCheckStatusCount: 10}, store: s, paymentClients: map[pb.CoinEnvironment]exchange.PaymentClient{pb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET: dev, pb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET: testnet}}
	for _, item := range []struct {
		env    pb.CoinEnvironment
		client *payoutClient
		other  *payoutClient
	}{{pb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET, dev, testnet}, {pb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET, testnet, dev}} {
		before := item.other.paid
		response, err := server.BatchProcessWithdraws(ctx, connect.NewRequest(&pb.BatchProcessWithdrawsRequest{Limit: 10, CoinEnvironment: item.env}))
		if err != nil || response.Msg.GetBatchSize() != 1 || response.Msg.GetDigest() != item.client.digest {
			t.Fatalf("environment %v: response=%v error=%v", item.env, response, err)
		}
		if item.client.paid != 1 || item.other.paid != before || len(item.client.transfers) != 1 || item.client.transfers[0].Amount != 90 || item.client.transfers[0].Address != fmt.Sprintf("%02x", int(item.env)) {
			t.Fatalf("wrong payout for environment %v: %+v", item.env, item.client)
		}
	}
	response, err := server.BatchMarkWithdraws(ctx, connect.NewRequest(&pb.BatchMarkWithdrawsRequest{Limit: 10}))
	if err != nil || len(response.Msg.GetSuccessWithdrawIds()) != 2 {
		t.Fatalf("confirmation=%v error=%v", response, err)
	}
}

func (client *withdrawalStatusClient) CheckTransactionStatus(_ context.Context, digest string) (exchange.TransactionStatus, error) {
	if digest == client.failedDigest {
		return 0, fmt.Errorf("chain unavailable")
	}
	return client.statuses[digest], nil
}

func TestBatchMarkWithdrawsReturnsSuccessfulBatches(t *testing.T) {
	storeInstance := setupExchangeStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	digests := []string{strings.Repeat("1", 43), strings.Repeat("2", 43), strings.Repeat("3", 43), strings.Repeat("4", 43)}
	batchIDs := make([]int64, len(digests))
	for index, digest := range digests {
		batch, err := storeInstance.SetWithdrawalBatch(ctx, db.SetWithdrawalBatchParams{
			TransactionDigest:      digest,
			TransactionBcsTypeName: "transaction",
			TransactionBcsBytes:    []byte{byte(index)},
			TotalPriorityFee:       3_000_000,
		})
		if err != nil {
			t.Fatalf("create batch: %v", err)
		}
		batchIDs[index] = batch.ProcessingWithdrawalID
	}
	server := &Server{
		config: &exchange.Config{WithdrawCheckStatusCount: 4},
		store:  storeInstance,
		paymentClient: &withdrawalStatusClient{
			statuses: map[string]exchange.TransactionStatus{
				digests[0]: exchange.SUCCESS,
				digests[1]: exchange.SUCCESS,
				digests[2]: exchange.PENDING,
			},
			failedDigest: digests[3],
		},
	}
	type result struct {
		response *connect.Response[pb.BatchMarkWithdrawsResponse]
		err      error
	}
	done := make(chan result, 1)
	go func() {
		response, err := server.BatchMarkWithdraws(ctx, connect.NewRequest(&pb.BatchMarkWithdrawsRequest{Limit: 4}))
		done <- result{response: response, err: err}
	}()
	select {
	case got := <-done:
		if got.err != nil {
			t.Fatalf("BatchMarkWithdraws: %v", got.err)
		}
		ids := got.response.Msg.GetSuccessWithdrawIds()
		slices.Sort(ids)
		if !slices.Equal(ids, batchIDs[:2]) {
			t.Fatalf("successful batch IDs=%v want %v", ids, batchIDs[:2])
		}
	case <-ctx.Done():
		t.Fatal("BatchMarkWithdraws did not return after checking successful batches")
	}
	for index, digest := range digests {
		var status string
		if err := storeInstance.GetConn().QueryRow(ctx,
			"SELECT withdrawal_status FROM processing_withdrawals WHERE transaction_digest = $1", digest).Scan(&status); err != nil {
			t.Fatalf("read batch status: %v", err)
		}
		want := "processing"
		if index < 2 {
			want = "succeeded"
		}
		if status != want {
			t.Errorf("batch %d status=%s want %s", batchIDs[index], status, want)
		}
	}
}

func TestBatchConfirmationUsesEachWithdrawalsChain(t *testing.T) {
	storeInstance := setupExchangeStore(t)
	ctx := context.Background()
	devDigest, testDigest := strings.Repeat("1", 43), strings.Repeat("2", 43)
	for _, item := range []struct {
		digest      string
		environment pb.CoinEnvironment
	}{{devDigest, pb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET}, {testDigest, pb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET}} {
		_, err := storeInstance.SetWithdrawalBatch(ctx, db.SetWithdrawalBatchParams{TransactionDigest: item.digest, TransactionBcsTypeName: "transaction", TransactionBcsBytes: []byte{1}, TotalPriorityFee: 1, CoinEnvironment: int32(item.environment)})
		if err != nil {
			t.Fatal(err)
		}
	}
	server := &Server{config: &exchange.Config{WithdrawCheckStatusCount: 10}, store: storeInstance, paymentClients: map[pb.CoinEnvironment]exchange.PaymentClient{
		pb.CoinEnvironment_COIN_ENVIRONMENT_DEVNET:  &withdrawalStatusClient{statuses: map[string]exchange.TransactionStatus{devDigest: exchange.SUCCESS}},
		pb.CoinEnvironment_COIN_ENVIRONMENT_TESTNET: &withdrawalStatusClient{statuses: map[string]exchange.TransactionStatus{testDigest: exchange.SUCCESS}},
	}}
	response, err := server.BatchMarkWithdraws(ctx, connect.NewRequest(&pb.BatchMarkWithdrawsRequest{Limit: 2}))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Msg.GetSuccessWithdrawIds()) != 2 {
		t.Fatalf("confirmed=%v", response.Msg.GetSuccessWithdrawIds())
	}
}
