package deduction

import (
	"context"
	"errors"
	"fmt"

	"connectrpc.com/connect"
	balancepkg "github.com/atticplaygroup/paid-services/infrastructure/internal/balance"
	metering "github.com/atticplaygroup/paid-services/infrastructure/internal/meter"
	pb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/account/v1"
	kvstorepb "github.com/atticplaygroup/paid-services/infrastructure/pkg/proto/gen/go/kvstore/v1"
	utils "github.com/atticplaygroup/paid-services/infrastructure/pkg/utils"
)

func formatPriceKey(usage *pb.Usage) string {
	return fmt.Sprintf("p:%d:%d", kvstorepb.ConnectionSource_CONNECTION_SOURCE_INTERNAL, usage.GetStorageBackend())
}

func (s *Server) SelectEnvironment(ctx context.Context, req *connect.Request[pb.SelectEnvironmentRequest]) (*connect.Response[pb.SelectEnvironmentResponse], error) {
	r := req.Msg
	if r.GetUserId() == "" || r.GetPriceCondition() == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("user and price condition are required"))
	}
	service := formatPriceKey(&pb.Usage{StorageBackend: r.GetStorageBackend()})
	environment, err := metering.SelectEnvironment(ctx, s.redisClient, s.balanceStore, r.GetUserId(), service, r.GetPriceCondition())
	if errors.Is(err, metering.ErrNoEligibleEnvironment) {
		return nil, connect.NewError(connect.CodePermissionDenied, err)
	}
	if err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	return connect.NewResponse(&pb.SelectEnvironmentResponse{CoinEnvironment: environment}), nil
}

func (s *Server) ReportUsage(ctx context.Context, req *connect.Request[pb.ReportUsageRequest]) (*connect.Response[pb.ReportUsageResponse], error) {
	r := req.Msg
	coin, environment := r.GetCoinType(), r.GetCoinEnvironment()
	if !s.multiEnvironment {
		coin, environment = 0, 0
	}
	store, err := balancepkg.ForEnvironment(s.balanceStore, int32(coin), int32(environment))
	if err != nil {
		return nil, err
	}
	totalPrice := int64(0)
	prices := make([]int64, 0, len(r.GetUsage()))
	for _, usage := range r.GetUsage() {
		key := formatPriceKey(usage)
		if environment != 0 {
			key = metering.PriceKey(key, coin, environment)
		}
		unitPrice, err := s.getPrice(ctx, key, usage.GetMeterType().Enum())
		if err != nil {
			return nil, fmt.Errorf("report usage get unit price: %w", err)
		}
		price := int64(float64(usage.GetUnitCount())*unitPrice) * utils.INFLATION
		totalPrice += price
		prices = append(prices, price)
	}
	if _, err := store.Deduct(ctx, r.GetUserId(), totalPrice); err != nil {
		if errors.Is(err, balancepkg.ErrNotFound) {
			return nil, fmt.Errorf("account not found: %w", err)
		}
		return nil, fmt.Errorf("deduct balance: %w", err)
	}
	if s.feedbackEnabled && r.GetRequestId() != "" {
		for i, usage := range r.GetUsage() {
			s.storeFeedback(ctx, r.GetRequestId(), int32(usage.GetMeterType()), prices[i], int32(coin), int32(environment))
		}
	}
	return connect.NewResponse(&pb.ReportUsageResponse{}), nil
}
