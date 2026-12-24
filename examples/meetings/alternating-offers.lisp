(norm alternating-offers
  :description "The client opens with a topic and candidate meeting slots for the server. The recipient of an offer accepts one offered slot, or rejects the offer and proposes alternatives in one counter-propose message. Counteroffers alternate between the two. Only the recipient of the current offer may counteroffer or accept it. Acceptance by either completes the agreement; no further confirmation or acknowledgement is needed. Either may cancel a pending negotiation without giving a reason. After cancellation, the client may open a new request-propose. To cancel a confirmed meeting, use the cancel-meeting norm. To move one, use the reschedule-meeting norm.")

(message request-propose
  :sender client
  (field topic :type string :min-length 1
    :description "The meeting subject. Its duration and a broad timeframe such as next week are allowed; candidate times belong in options.")
  (field options :type list :min-items 1 :max-items 3 :format date-time)
  (field length :type string :format duration)
  (effect
    (start-instance)
    (set offered ?options)
    (set turn ?recipient)))

(message counter-propose
  :sender either
  (field options :type list :min-items 1 :max-items 3 :format date-time)
  (field length :type string :format duration)
  (precondition (equals turn ?sender))
  (effect
    (set offered ?options)
    (set turn ?recipient)))

(message accept-proposal
  :sender either
  (field slot :type string :format date-time)
  (precondition (and (equals turn ?sender) (member ?slot offered)))
  (effect
    (end-instance)))

(message cancel
  :sender either
  (effect
    (end-instance)))
