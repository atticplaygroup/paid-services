package middleware

import (
	"context"
	"fmt"
	"strconv"

	"connectrpc.com/connect"
)

type AuthConfig struct {
	UserIdHeaderName            string
	RequestIdHeaderName         string
	ExternalRequestIdHeaderName string
}

type sessionKey struct{}

type Session struct {
	UserId            string
	RequestId         string
	ExternalRequestId string
	CoinType          int32
	CoinEnvironment   int32
}

func NewAuthInterceptor(config *AuthConfig, unprotectedApis ...string) connect.UnaryInterceptorFunc {
	return func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			for _, authNotRequired := range unprotectedApis {
				if req.Spec().Procedure == authNotRequired {
					return next(ctx, req)
				}
			}

			userId := req.Header().Get(config.UserIdHeaderName)
			if userId == "" {
				return nil, connect.NewError(connect.CodeUnauthenticated, fmt.Errorf("empty user_id"))
			}
			requestId := req.Header().Get(config.RequestIdHeaderName)
			if requestId == "" {
				return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("empty request_id"))
			}
			externalRequestId := req.Header().Get(config.ExternalRequestIdHeaderName)
			coinType, err := strconv.ParseInt(req.Header().Get("x-paid-coin-type"), 10, 32)
			if err != nil && req.Header().Get("x-paid-coin-type") != "" {
				return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("invalid coin type"))
			}
			environment, err := strconv.ParseInt(req.Header().Get("x-paid-coin-environment"), 10, 32)
			if err != nil && req.Header().Get("x-paid-coin-environment") != "" {
				return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("invalid coin environment"))
			}
			return next(context.WithValue(ctx, sessionKey{}, &Session{
				UserId:            userId,
				RequestId:         requestId,
				ExternalRequestId: externalRequestId,
				CoinType:          int32(coinType),
				CoinEnvironment:   int32(environment),
			}), req)
		}
	}
}

func SessionFromContext(ctx context.Context) (*Session, error) {
	session, ok := ctx.Value(sessionKey{}).(*Session)
	if !ok {
		return nil, fmt.Errorf("session not initialized")
	}
	return session, nil
}

func WithSession(ctx context.Context, s *Session) context.Context {
	return context.WithValue(ctx, sessionKey{}, s)
}
