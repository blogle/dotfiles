FROM nvidia/cuda:12.9.1-devel-ubuntu24.04@sha256:020bc241a628776338f4d4053fed4c38f6f7f3d7eb5919fecb8de313bb8ba47c AS build

ARG TRELLIS_COMMIT=7c600c64b547fddb989c66df0b1cb045add788ed

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates \
      cmake \
      g++ \
      git \
      ninja-build \
    && rm -rf /var/lib/apt/lists/*

RUN git init /src \
    && git -C /src remote add origin https://github.com/pwilkin/trellis.cpp.git \
    && git -C /src fetch --depth=1 origin "${TRELLIS_COMMIT}" \
    && git -C /src checkout --detach FETCH_HEAD \
    && test "$(git -C /src rev-parse HEAD)" = "${TRELLIS_COMMIT}" \
    && git -C /src submodule update --init --recursive --depth=1

RUN cmake -S /src -B /build -G Ninja \
      -DCMAKE_BUILD_TYPE=Release \
      -DGGML_CUDA=ON \
      -DCMAKE_CUDA_ARCHITECTURES=70-real \
      -DCMAKE_EXE_LINKER_FLAGS="-Wl,--no-as-needed -L/usr/local/cuda/targets/x86_64-linux/lib/stubs -lcuda" \
    && cmake --build /build --target trellis-server -j6

FROM nvidia/cuda:12.9.1-runtime-ubuntu24.04@sha256:1287141d283b8f06f45681b56a48a85791398c615888b1f96bfb9fc981392d98

ARG TRELLIS_COMMIT=7c600c64b547fddb989c66df0b1cb045add788ed

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /build/trellis-server /usr/local/bin/trellis-server
COPY --from=build /build/libggml*.so* /usr/local/lib/

LABEL org.opencontainers.image.source="https://github.com/blogle/dotfiles" \
      org.opencontainers.image.documentation="https://github.com/pwilkin/trellis.cpp" \
      org.opencontainers.image.revision="${TRELLIS_COMMIT}"

ENV LD_LIBRARY_PATH=/usr/local/lib:/usr/local/cuda/lib64:/run/opengl-driver/lib
ENTRYPOINT ["/usr/local/bin/trellis-server"]
