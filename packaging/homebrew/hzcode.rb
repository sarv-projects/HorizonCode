class Hzcode < Formula
  desc "HorizonCode — trust-kernel terminal coding agent with cryptographic receipts"
  homepage "https://github.com/sarv-projects/HorizonCode"
  version "0.1.0"
  # Update url & sha256 when cutting a tagged GitHub Release.
  url "https://github.com/sarv-projects/HorizonCode/archive/refs/heads/main.tar.gz"

  depends_on "oven-sh/bun/bun"
  depends_on "rust" => :build

  def install
    cd "kernel" do
      system "cargo", "build", "--release", "--locked", "--bin", "hz-kernel", "--bin", "hz-sandbox-exec"
    end
    libexec.install "app", "kernel", "bin"
    bin.install_symlink libexec/"bin/hzcode"
    bin.install_symlink libexec/"kernel/target/release/hz-kernel"
    bin.install_symlink libexec/"kernel/target/release/hz-sandbox-exec"
  end

  test do
    assert_match "hzcode", shell_output("#{bin}/hzcode --version")
  end
end
