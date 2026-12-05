require_relative 'cocoapods-active-support-backport'
require 'cocoapods'
require 'active_support/json'
require 'active_support/core_ext/object/json'

# Expo autolinking serializes its sandbox metadata through ActiveSupport.
# Exercise that path before pod install, including the obsolete option it uses.
payload = { 'modules' => [{ 'name' => 'NitoWalletCrypto', 'enabled' => true }] }
raise 'ActiveSupport JSON round trip failed' unless JSON.parse(payload.to_json) == payload
raise 'CocoaPods JSON compatibility failed' unless JSON.parse(JSON.generate(payload, quirks_mode: true)) == payload

inflector = ActiveSupport::Inflector
raise 'ActiveSupport backport is not active' unless inflector.method(:safe_constantize).owner == CocoaPodsActiveSupportBackport
raise 'Existing constant lookup failed' unless inflector.safe_constantize('String') == String
raise 'Missing constant lookup failed' unless inflector.safe_constantize('NitoMissingBuildConstant').nil?

lookup = Object.new
lookup.extend(CocoaPodsActiveSupportBackport)
def lookup.constantize(name)
  raise LoadError, name == 'ExpectedAutoload' ? 'Unable to autoload constant ExpectedAutoload' : 'Missing dependency'
end
raise 'Autoload lookup failed' unless lookup.safe_constantize('ExpectedAutoload').nil?
begin
  lookup.safe_constantize('UnexpectedAutoload')
  raise 'Unexpected LoadError was swallowed'
rescue LoadError => error
  raise unless error.message == 'Missing dependency'
end

puts "CocoaPods #{Pod::VERSION}, ActiveSupport #{ActiveSupport::VERSION::STRING}, JSON #{JSON::VERSION}: serialization passed."
