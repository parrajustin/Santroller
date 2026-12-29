# Build environment for the firmware and its host tests: cmake, ninja, the Arm GCC toolchain and python
# (build.py is run as `python`). Used by tools/docker/build.sh.
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    cmake ninja-build gcc-arm-none-eabi libnewlib-arm-none-eabi libstdc++-arm-none-eabi-newlib \
    g++ gcc python3 python-is-python3 python3-venv python3-pip git ca-certificates ccache \
    && rm -rf /var/lib/apt/lists/*
# The repo is mounted from the host, owned by another user
RUN git config --system --add safe.directory '*'
