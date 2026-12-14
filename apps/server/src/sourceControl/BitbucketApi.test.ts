import { assert, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";

import * as BitbucketApi from "./BitbucketApi.ts";

const repositoryJson = {
  full_name: "cafeai/cafe-code",
  links: {
    html: { href: "https://bitbucket.org/cafeai/cafe-code" },
    clone: [
      { name: "https", href: "https://bitbucket.org/cafeai/cafe-code.git" },
      { name: "ssh", href: "git@bitbucket.org:cafeai/cafe-code.git" },
    ],
  },
  mainbranch: { name: "main" },
};

function makeLayer(input: {
  readonly response: (request: HttpClientRequest.HttpClientRequest) => Response;
}) {
  const execute = vi.fn((request: HttpClientRequest.HttpClientRequest) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, input.response(request))),
  );

  const layer = BitbucketApi.layer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => execute(request)),
      ),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            CAFE_CODE_BITBUCKET_API_BASE_URL: "https://api.test.local/2.0",
            CAFE_CODE_BITBUCKET_EMAIL: "user@example.com",
            CAFE_CODE_BITBUCKET_API_TOKEN: "token",
          },
        }),
      ),
    ),
  );

  return { execute, layer };
}

it.effect("reads repository clone URLs", () => {
  const { layer } = makeLayer({
    response: () => Response.json(repositoryJson),
  });

  return Effect.gen(function* () {
    const bitbucket = yield* BitbucketApi.BitbucketApi;
    const cloneUrls = yield* bitbucket.getRepositoryCloneUrls({
      cwd: "/repo",
      repository: "cafeai/cafe-code",
    });

    assert.deepStrictEqual(cloneUrls, {
      nameWithOwner: "cafeai/cafe-code",
      url: "https://bitbucket.org/cafeai/cafe-code.git",
      sshUrl: "git@bitbucket.org:cafeai/cafe-code.git",
    });
  }).pipe(Effect.provide(layer));
});

it.effect("rejects invalid Bitbucket repository slugs before querying the API", () => {
  const { execute, layer } = makeLayer({
    response: () => Response.json(repositoryJson),
  });

  return Effect.gen(function* () {
    const bitbucket = yield* BitbucketApi.BitbucketApi;
    const error = yield* bitbucket
      .getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "single-segment",
      })
      .pipe(Effect.flip);

    assert.equal(error.detail.includes("workspace/repository"), true);
    assert.strictEqual(execute.mock.calls.length, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("reports auth status through the Bitbucket REST /user endpoint", () => {
  const { layer } = makeLayer({
    response: () => Response.json({ username: "bitbucket-user" }),
  });

  return Effect.gen(function* () {
    const bitbucket = yield* BitbucketApi.BitbucketApi;
    const auth = yield* bitbucket.probeAuth;

    assert.deepStrictEqual(auth, {
      status: "authenticated",
      account: Option.some("bitbucket-user"),
      host: Option.some("bitbucket.org"),
      detail: Option.none(),
    });
  }).pipe(Effect.provide(layer));
});
