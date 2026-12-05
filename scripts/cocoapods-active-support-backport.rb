# CocoaPods 1.17 requires ActiveSupport < 8. Backport the literal comparison
# from Rails 8.0.5.2 (GHSA-8474-xrp6-wh69) for this build process only.
require 'active_support'
require 'active_support/inflector'

unless ActiveSupport::VERSION::STRING == '7.2.3.2'
  abort 'Revalidate or remove the CocoaPods ActiveSupport backport for this version.'
end

module CocoaPodsActiveSupportBackport
  def safe_constantize(name)
    constantize(name)
  rescue NameError => error
    raise if error.name && !(name.to_s.split('::').include?(error.name.to_s) ||
      error.name.to_s == name.to_s)
  rescue LoadError => error
    message = error.respond_to?(:original_message) ? error.original_message : error.message
    constant_name = name.split('::').find { |part| !part.empty? } || name
    raise unless message.include?("Unable to autoload constant #{constant_name}")
  end
end

ActiveSupport::Inflector.singleton_class.prepend(CocoaPodsActiveSupportBackport)
